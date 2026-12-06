const config = {
  testDir: ".",
  testMatch: "*.spec.mjs",
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: [["list"], ["./count-reporter.mjs"]],
  use: { headless: true, viewport: { width: 1280, height: 800 }, screenshot: "only-on-failure" },
};

export default config;
