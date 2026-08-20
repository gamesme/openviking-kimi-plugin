---
name: ov
description: Show OpenViking memory plugin status — server, identity, last injection / recall, toggles
---

Show the OpenViking memory plugin status by running the bundled status script
and reporting its output to the user:

```bash
node "$KIMI_PLUGIN_ROOT/hooks/scripts/ov-status.mjs"
```

If `$KIMI_PLUGIN_ROOT` is not set in your environment, resolve the plugin
directory from this command's own location and run
`node <plugin-root>/hooks/scripts/ov-status.mjs` instead.

Additional user request: $ARGUMENTS
