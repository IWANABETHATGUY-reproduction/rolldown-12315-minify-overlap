# Rolldown PR #12315 minification overlap

The built-in chunk import map hook makes the PR head wait for every `renderChunk` hook before it minifies any chunk. The wait occurs even when `experimental.chunkImportMap.include` matches zero chunks. [Pull request](https://github.com/rolldown/rolldown/pull/12315) · [Code](https://github.com/rolldown/rolldown/blob/5dd3f4dd28adbe38029f51fc9f70b5615473fc77/crates/rolldown/src/utils/render_chunks.rs#L109-L135)

## Reproduce

Install Git, Node.js 24, rustup, `just`, and Vite+ (`vp`). Run these commands from the checkout.

```sh
bash prepare.sh
node minify-overlap.mjs 5
```

`prepare.sh` builds each pinned revision in its own directory. Each revision uses the repository's native debug profile.

| Directory | Revision |
| --- | --- |
| `base` | Merge base `498a8362db2a02cc720bc5d1a0594ed86c1fb0bf` |
| `main` | Target tip `eafb6006d6df4b3968089c0c9fe8df93fe701ea4` |
| `head` | PR head `5dd3f4dd28adbe38029f51fc9f70b5615473fc77` |

The script creates two entries. One has 16,000 calls to `globalThis.consume`. The other waits 900 ms in `renderChunk`. The script measures time from the first hook call to the end of `generate()`. It checks that the minified chunks have identical names and code across the builds.

## Sample results

The table shows median milliseconds across five runs per cell. The machine had an Apple M3 Pro and Node.js v24.22.3.

| Configuration | Merge base | Target tip | PR head |
| --- | ---: | ---: | ---: |
| Import map enabled | 925 | 928 | 1,225 |
| Import map disabled | 930 | 928 | 926 |
| Import map enabled with zero delay | 299 | 298 | 297 |
| Import map enabled with `minify: false` | 931 | 928 | 925 |

With the import map enabled, the median time after the delayed hook ended was 27 ms on the target tip and 324 ms on the PR head.

## Check the cause

```sh
bash prepare.sh head-bypass
REVIEW_PROFILE=map node minify-overlap.mjs 5 head head-bypass
```

The patch bypasses the wait in a separate copy of PR head. The include filter still matches zero chunks. The median was 1,220 ms before the patch and 924 ms after it. The output hashes matched.

## Run the runtime checks

```sh
node runtime-matrix.mjs
(cd head && vp run --filter rolldown-tests test:main behaviors/render-bundle.test.ts behaviors/chunk-import-map.test.ts)
```

The runtime matrix checks event order, live export values, and dynamic import identity against native Node.js. It varies module format, minification, sourcemaps, and import maps. All 512 comparisons matched. All 28 focused tests passed.
