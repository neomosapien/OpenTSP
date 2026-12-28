# OpenTSP website

The homepage of OpenTSP: what the project is, its parts and their status, the research questions, news, and the ways to start. The site includes an [AI-native FPGA case study](#ai-native-fpga-case-study) at `ai-native/` and the [playground](../opentsp-web/README.md) at `playground/`. It is a directory of static files. The homepage loads nothing from other hosts, sets no cookies and works without a server part.

## Build and serve

The build needs what the [playground](../opentsp-web/README.md#build-and-serve) needs. From the repository root:

~~~bash
just site-serve
~~~

This builds the site into `target/site` and serves it at <http://127.0.0.1:8080>. To host it, run `python3 opentsp-site/build.py --out DIR` and copy `DIR` to any static web server, at any path. The playground of this build has no whole-model example, because the license of its weights must be [checked first](../opentsp-web/README.md#whole-model-example).

## Change

`site/index.html` holds the homepage text and `site/style.css` the shared design. When a part of the project changes, change these places together:

- **One system, from model to hardware** links each part to its implementation or guide. Keep experimental capabilities and the RTL subset explicit.
- **What works today** has one row for each part. Use `now` for available parts or `partly` for partial coverage. The `ai-native` panel links the measured system to the case study.
- **Version 0.1 in numbers**: the test compares the numbers with the repository, except the number of chips.
- **News**: the newest entry first.

The links to files lead to the `main` branch on GitHub. The logo and the icon come from [`docs/images`](../docs/images) and Geist Mono from the playground. `site/fonts` holds Host Grotesk under the [SIL Open Font License](site/fonts/OFL.txt).

## AI-native FPGA case study

After `just site-serve`, open <http://127.0.0.1:8080/ai-native/>. The homepage links to this page in the opening section, project status and news. The [story](site/ai-native/index.html) shares the site navigation, footer, fonts and colors. It includes a board diagram, a stream visibility regression and a TSPC compilation example. Keep its paths relative so the site can be hosted below a prefix.

The build copies the [board run record](../docs/tang138k-run.json) into `ai-native/run.json`. The [player](site/ai-native/story.js) displays the recorded ID sequence at a slower pace on request. The static page contains the full answer and results even without JavaScript. The record contains no weights, bitstream or board access details. The [FPGA guide](../docs/fpga-prototype.md#measured-performance) describes the request, counter pairs and timing calculation.

When updating the example, capture the input, generated IDs, tokenizer pieces, image, RTL and report identities from the same run. Keep the static answer, rates, resource counts and links in sync. The homepage simulator recording below has its own source and timing.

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

It builds the site and needs Node.js with Playwright. It checks that the recorded run is current and that each cycle shows the values where the playground shows them. Every link must lead to a file, a heading or a part of the page, though links to other sites are only compared with those of the READMEs. The page runs in Chromium at seven widths from 320 to 1920 pixels, under a path as on a project page: nothing is cut off, no request fails or goes to another host, and the chip plays, pauses and changes its stage. The case study tests also recompute the measured rates, verify the profile and machine digests, and compare each replay step with the recorded IDs.
