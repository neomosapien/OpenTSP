# OpenTSP website

The homepage of OpenTSP: what the project is, its parts and their status, the research questions, news, and the ways to start. The site also holds the [playground](../opentsp-web/README.md) at `playground/`. It is a directory of static files. The homepage loads nothing from other hosts, sets no cookies and works without a server part.

## Build and serve

The build needs what the [playground](../opentsp-web/README.md#build-and-serve) needs. From the repository root:

~~~bash
just site-serve
~~~

This builds the site into `target/site` and serves it at <http://127.0.0.1:8080>. To host it, run `python3 opentsp-site/build.py --out DIR` and copy `DIR` to any static web server, at any path. The playground of this build has no whole-model example, because the license of its weights must be [checked first](../opentsp-web/README.md#whole-model-example).

## Change

`site/index.html` holds all text, and `site/style.css` the design. When a part of the project changes, change these places together:

- **One system, from model to hardware**: a part that is not released has the class `later` and the label **Coming soon**. Remove both when it is.
- **What works today**: one row for each part, with the state `now`, `partly` or `later`. The panel under it, `id="soon"`, introduces the parts that come next.
- **Version 0.1 in numbers**: the test compares the numbers with the repository, except the number of chips.
- **News**: the newest entry first.

The links to files lead to the `main` branch on GitHub. The logo and the icon come from [`docs/images`](../docs/images) and Geist Mono from the playground. `site/fonts` holds Host Grotesk under the [SIL Open Font License](site/fonts/OFL.txt).

## Recorded run

The chip at the top plays a run of the simulator: one transformer layer, the program case `model/ts_block_p15.ref`. `site/run.json` says where values are and which units act in each cycle; it holds no weights and no contents of values. `site/chip.js` draws it at 18 cycles a second. After a change of the program or its timing, make the file again:

~~~bash
just web-build
node opentsp-site/record.mjs
~~~

## Test

~~~bash
just site-test
~~~

It builds the site and needs Node.js with Playwright. It checks that the recorded run is current and that each cycle shows the values where the playground shows them. Every link must lead to a file, a heading or a part of the page, though links to other sites are only compared with those of the READMEs. The page runs in Chromium at seven widths from 320 to 1920 pixels, under a path as on a project page: nothing is cut off, no request fails or goes to another host, and the chip plays, pauses and changes its stage.
