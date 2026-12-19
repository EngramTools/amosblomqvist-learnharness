# Issue 103 style screenshots

Generate headless-browser captures for the speaking step and Read or listen views:

```sh
cd plugins/language-coach
node --import tsx tests/view-styles.browser.mjs
```

PNG files are written here when Chrome/Chromium or the LearnHarness browser helper can launch.
Set `LH_VIEW_STYLES_EVIDENCE` to override this directory. Attach the six PNGs to the PR.
