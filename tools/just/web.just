# The browser playground (opentsp-web). The build needs the Rust target wasm32-unknown-unknown.

# Build the static site into target/web.
web-build:
    ${PYTHON:-python3} opentsp-web/build.py

# Build the site and serve it on this machine.
web-serve port="8080": web-build
    ${PYTHON:-python3} -m http.server --bind 127.0.0.1 --directory target/web {{port}}

# The page's own logic, and the WebAssembly simulator against the native tools on every program case.
web-test: web-build
    cargo build --release -p ots-asm -p tsp-iss
    node --test opentsp-web/tests/model.test.mjs opentsp-web/tests/picture.test.mjs opentsp-web/tests/parity.test.mjs

# The built page in Chromium (Playwright).
web-page-test: web-build
    node --test opentsp-web/tests/page.test.mjs
