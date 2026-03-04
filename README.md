# Git Gateway Service

完全兼容 Netlify CMS 2.0 / Decap CMS 的 Git Gateway 服务。
基于Cloudflare Worker。

## 快速开始

### 1. 安装依赖
```bash
npm install
```

### 2. 配置环境变量
```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put GITHUB_PAT
npx wrangler secret put COMMITTER_NAME
npx wrangler secret put COMMITTER_EMAIL
```

### 3. 部署
```bash
npx wrangler login
npx wrangler deploy
```

## 配置

在 Netlify CMS 的 config.yml 中必须指定仓库：

```yaml
backend:
  name: git-gateway
  branch: master
  base_url: https://your-domain.com
  identity_url: https://your-domain.com/identity
  gateway_url: https://your-domain.com/git/github
  repo: owner/repo #必填
```

## 主要端点

认证：
- POST /identity/token - 获取访问令牌
- GET /identity/user - 获取用户信息

Git API：
- POST /git/github/git/trees - 创建 Git 树
- POST /git/github/git/blobs - 创建 Blob
- POST /git/github/git/commits - 创建提交
- PATCH /git/github/git/refs/heads/:branchName - 更新分支

管理端点：
- GET /health - 健康检查
- POST /admin/config - 保存 CMS 配置
- PUT /admin/change-password - 修改密码

## 注意事项

- 仓库信息必须从 config.yml 的 backend.repo 获取
