# Project Validator Example

This example demonstrates an opt-in `markdown-chroma check` project validator that inspects cross-document claim links from `send.md` to `evidence/send.md` and requires a nonempty `git_refs` pin in the evidence page's YAML frontmatter for every repository cited under the linked claim anchor.

## Run without authorizing validators

```sh
node ../../dist/cli.cjs check --root . --json
```

The declared validator `evidence-pins` is skipped (`status: "skipped"`), its module is not loaded or executed, and the command exits `0` using the native reference checks.

Requesting the validator explicitly without authorization fails:

```sh
node ../../dist/cli.cjs check --root . --validator evidence-pins --json
```

## Run with explicit validator authorization

```sh
node ../../dist/cli.cjs check --root . --allow-validators --strict --json
```

Filter to a single scenario file while keeping the full directory as the index root so companion pages in `evidence/` remain indexed and readable:

```sh
node ../../dist/cli.cjs check --root . --include send.md --allow-validators --strict --json
```

See `docs/VALIDATORS.md` in the repository for the full configuration schema, module API, output contract, and trust model.
