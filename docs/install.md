# Install in OpenCode

## From a release checkout

Check out the release tag and run the local installer:

```sh
git clone --branch v0.1.1 https://github.com/cxy20219/oh-my-team.git
cd oh-my-team
pnpm install
pnpm build
pnpm install:opencode
```

Add the printed plugin entry to `~/.config/opencode/opencode.jsonc` and reload
with `opencode reload`. npm publishing is not part of the default release
workflow yet.

## Local development copy

For a checkout, install a local runtime copy so the OpenCode server does not
depend on the repository's module cache. The copy symlinks `@opencode/plugin`
to the checkout, so moving the checkout invalidates this development install.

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

Re-run the installer after changing the plugin, then `opencode reload`.

Never register the repository checkout itself, or a symlink to it, in
`plugins`. While the checkout is being rebuilt the server can import a
half-written `dist` and every request fails with a plugin activation error.
If an earlier setup created `~/.config/opencode/plugins/oh-my-team`, remove it
before reloading.

For an already-running service, install into a **new** directory so the server
sees fresh module URLs, then update the `plugins` entry:

```sh
OH_MY_TEAM_PLUGIN_DIR=~/.config/opencode/oh-my-team-plugin-2 pnpm install:opencode
```


## Verify

```sh
opencode plugin list
```

The plugin list should show `oh-my-team`. Then run this in the project TUI:

```text
/team-init
```

`team-init` creates `.oh-my-team/`, registers the project-local Chief agent, and
switches the current session to Chief. The command does not ask the model to
continue, so initialization finishes in well under a second. Chief is not
registered in projects that have not been initialized.

```sh
opencode api get /api/agent/chief
```
