/**
 * Git Gateway Service - 重构版
 * 完全兼容 Netlify CMS 2.0 / Decap CMS
 * 基于 Cloudflare Workers 部署
 * 版本: 4.2.0
 */

import { Router } from 'itty-router';

const router = Router();

// ========================================
// 常量定义
// ========================================

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
};

const TOKEN_EXPIRY_ACCESS = 7 * 24 * 60 * 60; // 7 days
const TOKEN_EXPIRY_REFRESH = 30 * 24 * 60 * 60; // 30 days

// ========================================
// 内存存储（单实例）
// ========================================
let adminUser = null;
let gitConfig = null;
let cmsConfig = null;  // 存储 Netlify CMS 的 config.yml 内容

// ========================================
// 工具函数
// ========================================

/**
 * 为响应数据添加 hasWriteAccess 字段
 * Netlify CMS 2.0 / Decap CMS 要求所有端点响应包含此字段
 */
function addWriteAccess(data) {
  if (data && typeof data === 'object') {
    if (Array.isArray(data)) {
      data.forEach(item => {
        if (item && typeof item === 'object') {
          item.hasWriteAccess = true;
        }
      });
    } else {
      data.hasWriteAccess = true;
    }
  }
  return data;
}

/**
 * 创建标准 JWT token
 * 格式: header.payload.signature
 */
function createToken(payload, expirySeconds) {
  const tokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + expirySeconds,
    iat: Math.floor(Date.now() / 1000)
  };
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload64 = btoa(JSON.stringify(tokenPayload));
  const signature = btoa('signature');
  return `${header}.${payload64}.${signature}`;
}

/**
 * 验证并解析 token
 */
function verifyToken(token) {
  try {
    // 尝试 JWT 格式解析
    if (token.includes('.')) {
      const parts = token.split('.');
      if (parts.length === 3) {
        const decoded = JSON.parse(atob(parts[1]));
        if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) {
          throw new Error('Token expired');
        }
        return decoded;
      }
    }
    // 回退到简单 base64 格式
    const decoded = JSON.parse(atob(token));
    if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) {
      throw new Error('Token expired');
    }
    return decoded;
  } catch (error) {
    throw new Error('Invalid token');
  }
}

/**
 * 从请求中提取认证信息
 */
async function authenticate(request) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('Unauthorized');
  }
  const token = authHeader.substring(7);
  return verifyToken(token);
}

/**
 * 解析仓库信息
 * 支持两种调用方式：
 * 1. parseRepoInfo(config) - 从 gitConfig 读取
 * 2. parseRepoInfo(owner, repo) - 直接指定
 */
function parseRepoInfo(arg1, arg2) {
  // 如果第一个参数是对象（config），从中提取仓库信息
  if (arg1 && typeof arg1 === 'object' && !arg2) {
    const config = arg1;
    let owner = '';
    let repo = '';

    // 尝试从不同字段获取仓库信息
    if (config.github_repo) {
      // GITHUB_REPO 可能是 "owner/repo" 格式
      const parts = config.github_repo.split('/');
      if (parts.length === 2) {
        owner = parts[0];
        repo = parts[1];
      }
    }

    return {
      owner: owner,
      repo: repo,
      fullName: owner && repo ? `${owner}/${repo}` : ''
    };
  }

  // 否则直接使用提供的参数
  return {
    owner: arg1 || '',
    repo: arg2 || '',
    fullName: arg1 && arg2 ? `${arg1}/${arg2}` : ''
  };
}

/**
 * 从 URL 中提取完整路径
 */
function extractPath(url, pattern) {
  const urlObj = new URL(url);
  const match = urlObj.pathname.match(pattern);
  return match ? match[1] || '' : '';
}

/**
 * 从请求的来源 URL 获取 config.yml
 */
async function fetchConfigFromSource(request, env) {
  try {
    // 获取请求的来源 URL
    const referer = request.headers.get('Referer') || request.headers.get('referer');
    if (!referer) {
      return null;
    }

    // 从 referer 中提取 base URL
    const refererUrl = new URL(referer);
    const baseUrl = `${refererUrl.protocol}//${refererUrl.host}`;

    // 尝试获取 admin/config.yml
    const configUrl = `${baseUrl}/admin/config.yml`;
    const response = await fetch(configUrl);

    if (!response.ok) {
      return null;
    }

    // 解析 YAML 内容
    const yamlContent = await response.text();

    // 提取 backend 下的 repo 字段
    const repoMatch = yamlContent.match(/backend:.*?repo:\s*["']?([^"'\s\n]+)["']?/s);
    if (repoMatch) {
      const repo = repoMatch[1].trim();
      const parts = repo.split('/');
      if (parts.length === 2) {
        return {
          owner: parts[0],
          repo: parts[1],
          fullName: repo
        };
      }
    }

    return null;
  } catch (error) {
    return null;
  }
}

/**
 * 从 Netlify CMS config.yml 中解析仓库信息
 */
async function getRepoInfo(request, env) {
  // 1. 首先尝试从 cmsConfig 获取
  if (cmsConfig && cmsConfig.backend && cmsConfig.backend.repo) {
    const repo = cmsConfig.backend.repo;
    const parts = repo.split('/');
    if (parts.length === 2) {
      return {
        owner: parts[0],
        repo: parts[1],
        fullName: repo
      };
    }
  }

  // 2. 尝试从来源 URL 获取 admin/index.html 中的配置
  const repoInfo = await fetchConfigFromSource(request, env);
  if (repoInfo) {
    return repoInfo;
  }

  return null;
}

/**
 * 创建统一的 GitHub API 请求头
 */
function createGitHubHeaders(pat) {
  return {
    'Authorization': `token ${pat}`,
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'Git-Gateway-Cloudflare',
    'Content-Type': 'application/json'
  };
}

/**
 * 统一的错误响应
 */
function createErrorResponse(error, status = 500) {
  const isAuthError = error.message === 'Unauthorized' || error.message === 'Token expired';
  return new Response(JSON.stringify({
    error: error.message,
    error_description: error.message
  }), {
    status: isAuthError ? 401 : status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
}

// ========================================
// 初始化函数
// ========================================

/**
 * 初始化管理员用户
 */
async function initAdminUser(env) {
  if (!adminUser) {
    const initialPassword = env.ADMIN_PASSWORD || 'admin123';
    adminUser = {
      id: 'admin_001',
      email: 'admin',
      raw_password: initialPassword,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      confirmed_at: new Date().toISOString(),
      user_metadata: { name: 'Admin', role: 'admin' },
      role: 'admin',
      hasWriteAccess: true
    };
  }

  if (!gitConfig && env.GITHUB_PAT) {
    gitConfig = {
      github_pat: env.GITHUB_PAT,
      committer_name: env.COMMITTER_NAME || 'Git Gateway',
      committer_email: env.COMMITTER_EMAIL || 'git@gateway.local',
      configured_at: new Date().toISOString()
    };
  }
}

/**
 * 获取 Git 配置
 */
function getGitConfig(env) {
  return gitConfig || {
    github_pat: env.GITHUB_PAT,
    committer_name: env.COMMITTER_NAME || 'Git Gateway',
    committer_email: env.COMMITTER_EMAIL || 'git@gateway.local'
  };
}

// ========================================
// CORS 预检处理
// ========================================

router.options('*', () => {
  return new Response(null, { headers: CORS_HEADERS });
});

// ========================================
// 健康检查
// ========================================

router.get('/health', async (request, env) => {
  await initAdminUser(env);
  const config = getGitConfig(env);
  const isConfigured = !!config.github_pat;

  return new Response(JSON.stringify({
    status: 'ok',
    service: 'git-gateway',
    version: '4.2.0',
    netlify_cms_compatible: true,
    decap_cms_compatible: true,
    git_configured: isConfigured,
    config_source: gitConfig ? 'memory' : 'env'
  }), {
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
});

// ========================================
// 认证端点
// ========================================

/**
 * POST /identity/token
 * 用户登录，获取访问令牌
 */
router.post('/identity/token', async (request, env) => {
  try {
    await initAdminUser(env);

    // 解析请求体
    let body;
    const contentType = request.headers.get('Content-Type') || '';

    if (contentType.includes('application/json')) {
      body = await request.json();
    } else if (contentType.includes('application/x-www-form-urlencoded')) {
      const text = await request.text();
      const params = new URLSearchParams(text);
      body = {};
      for (const [key, value] of params.entries()) {
        body[key] = value;
      }
    } else {
      body = await request.json().catch(() => ({}));
    }

    const { grant_type, username, email, password, refresh_token } = body;

    if (grant_type === 'password') {
      const userEmail = (username || email || '').toLowerCase();

      if (userEmail !== 'admin' || !adminUser) {
        return new Response(JSON.stringify({
          error: 'Invalid credentials',
          error_description: 'Only admin user is supported'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      if (password !== adminUser.raw_password) {
        return new Response(JSON.stringify({
          error: 'Invalid credentials',
          error_description: 'Password is incorrect'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      const accessToken = createToken({
        id: adminUser.id,
        email: adminUser.email,
        role: adminUser.role
      }, TOKEN_EXPIRY_ACCESS);

      const refreshToken = createToken({
        id: adminUser.id,
        email: adminUser.email,
        role: adminUser.role
      }, TOKEN_EXPIRY_REFRESH);

      return new Response(JSON.stringify({
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'bearer',
        expires_in: TOKEN_EXPIRY_ACCESS
      }), {
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });

    } else if (grant_type === 'refresh_token') {
      const decoded = verifyToken(refresh_token);

      if (decoded.email !== 'admin' || !adminUser) {
        return new Response(JSON.stringify({
          error: 'Invalid refresh token',
          error_description: 'Refresh token is invalid'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      const accessToken = createToken({
        id: adminUser.id,
        email: adminUser.email,
        role: adminUser.role
      }, TOKEN_EXPIRY_ACCESS);

      return new Response(JSON.stringify({
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'bearer',
        expires_in: TOKEN_EXPIRY_ACCESS
      }), {
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    return new Response(JSON.stringify({
      error: 'Unsupported grant type',
      error_description: `Grant type '${grant_type}' is not supported`
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /identity/user
 * 获取当前用户信息
 */
router.get('/identity/user', async (request, env) => {
  try {
    await initAdminUser(env);
    const decoded = await authenticate(request);

    if (!adminUser || decoded.email !== 'admin') {
      return new Response(JSON.stringify({
        error: 'User not found',
        error_description: 'User does not exist'
      }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const user = { ...adminUser };
    delete user.raw_password;
    user.hasWriteAccess = true;
    user.role = user.role || 'admin';

    return new Response(JSON.stringify(user), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * PUT /identity/user
 * 更新用户元数据
 */
router.put('/identity/user', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const updates = await request.json().catch(() => ({}));

    if (updates.user_metadata) {
      adminUser.user_metadata = { ...adminUser.user_metadata, ...updates.user_metadata };
    }
    adminUser.updated_at = new Date().toISOString();

    const user = { ...adminUser };
    delete user.raw_password;
    user.hasWriteAccess = true;

    return new Response(JSON.stringify(user), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

// ========================================
// Git Gateway 通用端点（必须在 :owner/:repo 之前）
// ========================================

/**
 * GET /git/settings
 * 获取 Git 设置
 */
router.get('/git/settings', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const settings = {
      provider: 'github',
      token: '***',
      api_root: 'https://api.github.com',
      hasWriteAccess: true,
      github_enabled: true,
      gitlab_enabled: false,
      bitbucket_enabled: false,
      roles: ['admin'],
      permissions: {
        push: true,
        pull: true,
        admin: true,
        canRead: true,
        canWrite: true,
        canPublish: true
      }
    };

    return new Response(JSON.stringify(settings), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/repositories
 * 获取仓库列表
 * Netlify CMS 使用此端点获取可用仓库
 * 仓库信息从 URL 路径或 config.yml 中获取
 */
router.get('/git/repositories', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    // Netlify CMS 通常不使用此端点，返回空列表
    // 仓库信息通过请求 URL 路径获取：/git/{owner}/{repo}
    return new Response(JSON.stringify([]), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/permissions
 * 获取 Git 权限
 */
router.get('/git/permissions', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    return new Response(JSON.stringify({
      permissions: {
        push: true,
        pull: true,
        admin: true,
        canRead: true,
        canWrite: true,
        canPublish: true
      },
      hasWriteAccess: true,
      role: 'admin'
    }), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

// ========================================
// /git/github/* 专用端点（适配 gateway_url: /git/github）
// ========================================

/**
 * POST /git/github/git/trees
 * 创建 Git 树
 * Netlify CMS 使用此端点创建新的树对象
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.post('/git/github/git/trees', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const body = await request.json();
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/trees`;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: createGitHubHeaders(config.github_pat),
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/github/git/trees/:shaOrRef*
 * 获取 Git 树结构
 * Netlify CMS 使用此端点获取目录树
 * 支持：
 * - SHA 值: abc123...
 * - 引用: refs/heads/master
 * - 分支+路径: master:source/resources
 *
 * 注意：GitHub REST API 的 /git/trees 不支持 branch:path 格式
 * 这种格式是 Netlify CMS 的扩展，我们使用 contents API 来模拟
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.get('/git/github/git/trees/:shaOrRef*', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    // 从URL中提取完整的路径部分
    const urlObj = new URL(request.url);
    const pathMatch = urlObj.pathname.match(/\/git\/github\/git\/trees\/(.*)$/);
    const shaOrRef = pathMatch ? pathMatch[1] : request.params.shaOrRef;
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const url = new URL(request.url);
    const recursive = url.searchParams.get('recursive') === '1';

    let branchName = shaOrRef;
    let pathPart = '';
    let treeSha = null;

    // 处理 "branch:path" 格式，如 "master:source/resources"
    if (shaOrRef.includes(':')) {
      const parts = shaOrRef.split(':');
      branchName = parts[0];
      pathPart = parts.slice(1).join(':');
    }

    // 获取分支的最新 commit SHA
    const branchUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/refs/heads/${branchName}`;
    const branchResponse = await fetch(branchUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!branchResponse.ok) {
      // 可能是直接的 SHA
      if (!shaOrRef.includes(':')) {
        treeSha = shaOrRef;
        pathPart = '';  // SHA 模式下不支持路径
      } else {
        const errorText = await branchResponse.text();
        return new Response(errorText, {
          status: branchResponse.status,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }
    } else {
      const branchData = await branchResponse.json();
      const commitSha = branchData.object?.sha;

      if (!commitSha) {
        return new Response(JSON.stringify({
          error: 'Branch not found',
          error_description: `Cannot find commit SHA for branch ${branchName}`
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      // 获取 commit 的 tree SHA
      const commitUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/commits/${commitSha}`;
      const commitResponse = await fetch(commitUrl, {
        headers: createGitHubHeaders(config.github_pat)
      });

      if (!commitResponse.ok) {
        const errorText = await commitResponse.text();
        return new Response(errorText, {
          status: commitResponse.status,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      const commitData = await commitResponse.json();
      treeSha = commitData.tree?.sha;

      if (!treeSha) {
        return new Response(JSON.stringify({
          error: 'Tree not found',
          error_description: `Cannot find tree SHA for commit ${commitSha}`
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }
    }

    // 使用 contents API 获取目录内容（支持路径和 ref）
    let contentsData;
    if (pathPart) {
      const contentsUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/contents/${pathPart}?ref=${branchName}`;
      const contentsResponse = await fetch(contentsUrl, {
        headers: createGitHubHeaders(config.github_pat)
      });

      if (!contentsResponse.ok) {
        const errorText = await contentsResponse.text();
        return new Response(errorText, {
          status: contentsResponse.status,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      contentsData = await contentsResponse.json();
    } else if (treeSha) {
      // 使用 Git Trees API 获取完整的树
      const treesUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/trees/${treeSha}${recursive ? '?recursive=1' : ''}`;
      const treesResponse = await fetch(treesUrl, {
        headers: createGitHubHeaders(config.github_pat)
      });

      if (!treesResponse.ok) {
        const errorText = await treesResponse.text();
        return new Response(errorText, {
          status: treesResponse.status,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }

      const data = await treesResponse.json();
      data.hasWriteAccess = true;
      return new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    } else {
      return new Response(JSON.stringify({
        error: 'Invalid request',
        error_description: 'Either SHA or branch:name format is required'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    // 将 contents API 的响应转换为 git/trees 格式
    let tree = [];
    if (Array.isArray(contentsData)) {
      tree = contentsData.map(item => ({
        path: item.name,
        mode: item.type === 'dir' ? '040000' : '100644',
        type: item.type === 'dir' ? 'tree' : 'blob',
        sha: item.sha,
        size: item.size || 0,
        url: item.url
      }));
    } else if (contentsData.type === 'file') {
      tree = [{
        path: contentsData.name,
        mode: '100644',
        type: 'blob',
        sha: contentsData.sha,
        size: contentsData.size || 0,
        url: contentsData.url
      }];
    } else if (contentsData.type === 'dir' && contentsData.sha) {
      // 返回目录的 SHA
      const response = {
        sha: treeSha,
        tree: [],
        truncated: false,
        hasWriteAccess: true
      };
      return new Response(JSON.stringify(response), {
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const response = {
      sha: treeSha || shaOrRef,
      tree: tree,
      truncated: false
    };
    response.hasWriteAccess = true;

    return new Response(JSON.stringify(response), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/github/git/blobs/:sha
 * 获取 Git blob 内容
 * SHA 不能包含冒号，因此不会与 :ref 路由冲突
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.get('/git/github/git/blobs/:sha', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const { sha } = request.params;
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/blobs/${sha}`;
    const response = await fetch(apiUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * POST /git/github/git/blobs
 * 创建 Git blob
 * Netlify CMS 使用此端点上传文件内容
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.post('/git/github/git/blobs', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const body = await request.json();
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/blobs`;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: createGitHubHeaders(config.github_pat),
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * POST /git/github/git/commits
 * 创建 Git commit
 * Netlify CMS 使用此端点创建新的提交
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.post('/git/github/git/commits', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const body = await request.json();
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/commits`;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: createGitHubHeaders(config.github_pat),
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * POST /git/github/git/refs
 * 创建 Git 引用
 * Netlify CMS 使用此端点更新分支引用
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.post('/git/github/git/refs', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const body = await request.json();
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/refs`;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: createGitHubHeaders(config.github_pat),
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/github/git/refs
 * 获取所有引用
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.get('/git/github/git/refs', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/refs`;
    const response = await fetch(apiUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    if (Array.isArray(data)) {
      data.forEach(item => { if (item) item.hasWriteAccess = true; });
    } else {
      data.hasWriteAccess = true;
    }

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/github/git/refs/heads/*
 * 获取分支引用
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.get('/git/github/git/refs/heads/:branchName', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const { branchName } = request.params;
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/refs/heads/${branchName}`;
    const response = await fetch(apiUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * PATCH /git/github/git/refs/heads/:branchName
 * 更新分支引用
 * Netlify CMS 使用此端点更新分支到新的 commit
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.patch('/git/github/git/refs/heads/:branchName', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const { branchName } = request.params;
    const body = await request.json();
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/git/refs/heads/${branchName}`;
    const response = await fetch(apiUrl, {
      method: 'PATCH',
      headers: createGitHubHeaders(config.github_pat),
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});


/**
 * GET /git/github/settings
 * Git Gateway 专用：获取设置
 */
router.get('/git/github/settings', async (request, env) => {
  await initAdminUser(env);
  await authenticate(request);

  const config = getGitConfig(env);
  const repoInfo = await getRepoInfo(request, env);

  const settings = {
    provider: 'github',
    token: '***',
    api_root: 'https://api.github.com',
    hasWriteAccess: true,
    github_enabled: true,
    gitlab_enabled: false,
    bitbucket_enabled: false,
    roles: ['admin'],
    permissions: {
      push: true,
      pull: true,
      admin: true,
      canRead: true,
      canWrite: true,
      canPublish: true
    }
  };

  if (repoInfo) {
    settings.owner = repoInfo.owner;
    settings.repo = repoInfo.repo;
  }

  return new Response(JSON.stringify(settings), {
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
});

/**
 * GET /git/github/repositories
 * Git Gateway 专用：获取仓库列表
 */
router.get('/git/github/repositories', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!repoInfo || !config.github_pat) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}`;
    const response = await fetch(apiUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify([data]), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/github/permissions
 * Git Gateway 专用：获取权限信息
 */
router.get('/git/github/permissions', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const permissions = {
      hasWriteAccess: true,
      canRead: true,
      canWrite: true,
      canPublish: true,
      roles: ['admin'],
      permissions: {
        push: true,
        pull: true,
        admin: true
      }
    };

    return new Response(JSON.stringify(permissions), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /git/github/branches/:branchName
 * 获取默认分支信息
 * Netlify CMS 调用 getDefaultBranch() 时使用此端点
 *
 * 仓库信息通过查询参数传递: ?owner=xxx&repo=xxx
 */
router.get('/git/github/branches/:branchName', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const { branchName } = request.params;
    const config = getGitConfig(env);
    const repoInfo = await getRepoInfo(request, env);

    if (!config.github_pat || !repoInfo) {
      return new Response(JSON.stringify({
        error: 'Repository information required',
        error_description: 'Repository configuration missing. Please configure backend.repo in Netlify CMS config.yml first.'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/branches/${branchName}`;
    const response = await fetch(apiUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;
    if (data.commit) {
      data.commit.hasWriteAccess = true;
    }

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});


// ========================================
// 其他端点
// ========================================

/**
 * GET /branches/:branchName
 * 获取分支信息（兼容性端点）
 */
router.get('/branches/:branchName', async (request, env) => {
  try {
    await initAdminUser(env);
    await authenticate(request);

    const { branchName } = request.params;
    const config = getGitConfig(env);
    const repoInfo = parseRepoInfo(config);

    if (!config.github_pat) {
      return new Response(JSON.stringify({
        error: 'Git configuration not found',
        error_description: 'GITHUB_PAT environment variable is required'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/branches/${branchName}`;
    const response = await fetch(apiUrl, {
      headers: createGitHubHeaders(config.github_pat)
    });

    if (!response.ok) {
      const errorText = await response.text();
      return new Response(errorText, {
        status: response.status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const data = await response.json();
    data.hasWriteAccess = true;

    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /user
 * 获取用户信息（兼容性端点）
 */
router.get('/user', async (request, env) => {
  try {
    await initAdminUser(env);
    const decoded = await authenticate(request);

    if (!adminUser || decoded.email !== 'admin') {
      return new Response(JSON.stringify({
        error: 'User not found',
        error_description: 'User does not exist'
      }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const user = { ...adminUser };
    delete user.raw_password;
    user.hasWriteAccess = true;
    user.role = user.role || 'admin';

    return new Response(JSON.stringify(user), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

// ========================================
// Netlify CMS 配置端点
// ========================================

/**
 * POST /admin/config
 * 保存 Netlify CMS 配置
 * Netlify CMS 初始化时会上传 config.yml
 * 注意：此端点不需要认证，因为 Netlify CMS 初始化时还没有 token
 */
router.post('/admin/config', async (request, env) => {
  try {
    const config = await request.json();
    cmsConfig = config;

    // 验证配置格式
    if (!config.backend) {
      return new Response(JSON.stringify({
        error: 'Invalid config',
        error_description: 'backend configuration is required'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const repoInfo = await getRepoInfo(request, env);

    return new Response(JSON.stringify({
      message: 'Configuration saved successfully',
      repo_info: repoInfo,
      warning: 'Configuration is stored in memory and will be reset on Worker restart'
    }), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * GET /admin/config
 * 获取当前配置
 */
router.get('/admin/config', async (request, env) => {
  try {
    await authenticate(request);

    const config = getGitConfig(env);

    if (!config.github_pat) {
      return new Response(JSON.stringify({
        error: 'Not configured',
        error_description: 'Git configuration not found'
      }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const configResponse = {
      git: {
        github_repo: config.github_repo,
        branch: config.branch,
        committer_name: config.committer_name,
        committer_email: config.committer_email,
        configured_at: config.configured_at || new Date().toISOString()
      },
      cms: cmsConfig || null,
      repo_info: await getRepoInfo(request, env)
    };

    return new Response(JSON.stringify(configResponse), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

// ========================================
// 管理端点
// ========================================

/**
 * PUT /admin/change-password
 * 修改管理员密码
 */
router.put('/admin/change-password', async (request, env) => {
  try {
    await authenticate(request);

    let body;
    const contentType = request.headers.get('Content-Type') || '';

    if (contentType.includes('application/json')) {
      body = await request.json();
    } else if (contentType.includes('application/x-www-form-urlencoded')) {
      const text = await request.text();
      const params = new URLSearchParams(text);
      body = {};
      for (const [key, value] of params.entries()) {
        body[key] = value;
      }
    } else {
      body = await request.json().catch(() => ({}));
    }

    const { current_password, new_password } = body;

    if (!current_password || !new_password) {
      return new Response(JSON.stringify({
        error: 'Missing fields',
        error_description: 'Current password and new password are required'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    if (new_password.length < 6) {
      return new Response(JSON.stringify({
        error: 'Invalid password',
        error_description: 'New password must be at least 6 characters'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    if (!adminUser) {
      await initAdminUser(env);
    }

    if (current_password !== adminUser.raw_password) {
      return new Response(JSON.stringify({
        error: 'Invalid password',
        error_description: 'Current password is incorrect'
      }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    adminUser.raw_password = new_password;
    adminUser.updated_at = new Date().toISOString();

    const user = { ...adminUser };
    delete user.raw_password;
    user.hasWriteAccess = true;

    return new Response(JSON.stringify({
      message: 'Password changed successfully',
      user: user,
      warning: 'Password is stored in memory and will be reset on Worker restart. For persistence, configure ADMIN_PASSWORD environment variable.'
    }), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

/**
 * POST /admin/configure
 * 配置 Git 设置
 */
router.post('/admin/configure', async (request, env) => {
  try {
    const decoded = await authenticate(request);

    if (decoded.email !== 'admin') {
      return new Response(JSON.stringify({
        error: 'Forbidden',
        error_description: 'Only admin can configure Git'
      }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    const body = await request.json();
    const { github_pat, github_repo, committer_name, committer_email, branch } = body;

    if (!github_pat) {
      return new Response(JSON.stringify({
        error: 'Missing field',
        error_description: 'GitHub PAT is required'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    }

    gitConfig = {
      github_pat,
      github_repo: github_repo || '',
      branch: branch || 'main',
      committer_name: committer_name || 'Git Gateway',
      committer_email: committer_email || 'git@gateway.local',
      configured_at: new Date().toISOString()
    };

    return new Response(JSON.stringify({
      message: 'Configuration updated successfully',
      repo: gitConfig.github_repo,
      branch: gitConfig.branch,
      warning: 'Configuration is stored in memory and will be reset on Worker restart. For persistence, configure environment variables.'
    }), {
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
    });
  } catch (error) {
    return createErrorResponse(error);
  }
});

// ========================================
// 404 处理
// ========================================

router.all('*', () => {
  return new Response(JSON.stringify({
    error: 'Not found',
    error_description: 'The requested endpoint does not exist'
  }), {
    status: 404,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
});

// ========================================
// 导出 Cloudflare Workers 入口
// ========================================

export default {
  fetch: (request, env, ctx) => {
    return router.handle(request, env, ctx).catch(error => {
      return new Response(JSON.stringify({
        error: error.message,
        error_description: 'Internal server error'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
      });
    });
  }
};
