# Working on the ESSPI plugin itself

> This page is for people who **maintain or contribute to the ESSPI source code**. If you only want to install and use ESSPI, read the [README](../README.md) instead.

## Checks to run before a release

```bash
npm install
npm test                 # the whole suite; the maintainers run it with --test-concurrency=1
npm run check:types
npm run validate         # strict plugin validation + portability checks
```

Run the checks before releasing a new version.

## The VS Code extension

It builds with Node alone (no dependencies, no network):

```bash
node extensions/esspi-launcher/scripts/build-vsix.mjs
```

See [extensions/esspi-launcher/README.md](../extensions/esspi-launcher/README.md) for the details.

## Related documents

[Architecture](ARCHITECTURE.md) · [Security model](SECURITY-MODEL.md) · [Security review](SECURITY-REVIEW.md) · [Beta.14 design and implementation record](BETA14-ATD-PROPOSAL.md) · [Beta.14 manual testing](BETA14-MANUAL-TESTING.md) · [Live-validation plan (reference)](BETA14-LIVE-VALIDATION-PLAN.md) · [Publishing checklist](PUBLISHING.md) · [Changelog](../CHANGELOG.md)
