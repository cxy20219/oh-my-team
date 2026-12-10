# Release

## Local check

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm --filter @oh-my-team/core pack --pack-destination /tmp/oh-my-team-pack
pnpm --filter @oh-my-team/opencode pack --pack-destination /tmp/oh-my-team-pack
```

Inspect both tarballs. The OpenCode package must contain `dist/index.js`,
`dist/index.d.ts`, and a dependency on the same `@oh-my-team/core` version.

## Publish

Publish `core` first; `opencode` depends on it.

```sh
npm login
pnpm --filter @oh-my-team/core publish --access public
pnpm --filter @oh-my-team/opencode publish --access public
```

The package is private until the npm scope exists and the account is logged in.
GitHub Actions can publish on a `v*` tag when `NPM_TOKEN` is configured; see
`.github/workflows/release.yml`.
