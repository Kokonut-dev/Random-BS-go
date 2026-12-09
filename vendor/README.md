# Vendored dependencies

Pinned copies of the only third-party runtime dependency, kept in-repo so the game
runs offline and in the Arena preview sandbox without hitting a CDN.

| Path | Package | Version | License |
|---|---|---|---|
| `three/build/three.module.js` | `three` | 0.160.0 | MIT (see `three/LICENSE`) |
| `three/addons/environments/RoomEnvironment.js` | `three` (examples/jsm) | 0.160.0 | MIT |

`index.html` maps the bare specifiers `three` and `three/addons/` to these files, so
`src/**` imports stay identical to upstream docs.

## Updating

```bash
cd /tmp && npm pack three@<version> && tar xzf three-<version>.tgz
cp package/build/three.module.js            vendor/three/build/
cp package/examples/jsm/environments/RoomEnvironment.js vendor/three/addons/environments/
cp package/LICENSE                          vendor/three/LICENSE
```

Then bump the version above and the import map stays unchanged.
