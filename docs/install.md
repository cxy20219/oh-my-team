# Install in OpenCode

The plugin is not published to npm. Install a self-contained local copy so the
OpenCode server does not depend on the repository's module cache.

```sh
pnpm install:opencode
```

This creates:

```text
~/.config/opencode/oh-my-team-plugin/
├── dist/
├── package.json
└── node_modules/
    ├── @oh-my-team/core/
    └── @opencode/plugin -> <repo>/packages/opencode/node_modules/@opencode/plugin
```

Add the plugin to the global config once:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": ["file:///Users/you/.config/opencode/oh-my-team-plugin"]
}
```

Then reload:

```sh
opencode reload
```

## Why a copy

A symlink to `packages/opencode` works for development, but a long-running
OpenCode service caches ES module URLs. Rebuilding can leave the service with a
stale core module and the plugin turns red. Copying the runtime files to a new
directory gives the server fresh module URLs.

Re-run `pnpm install:opencode` after changing the plugin, then `opencode reload`.

## Verify

```sh
opencode plugin list
opencode api get /api/agent/chief
```

The plugin list should show `oh-my-team`, and the agent response should include
the Chief registered by the plugin.
