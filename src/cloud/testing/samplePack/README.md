# samplePack

A made-up brand ("Sample Studio", slate and green) in the form of docs/spec.md §13.18: the tests' brand, and the start of a
real pack. `halugraph-cloud brand check --strict` passes with two warnings: it has no icon files (the site makes an icon of the
name's first letter) and no editor picture. Keep it complete: a new text or colour key belongs here in the same change
(`src/cloud/brandPack.test.ts` checks it).

To see it: `npm run build`, then `npm run dev:cloud -- --auth password --signup --brand src/cloud/testing/samplePack`.

It has no `agents` list, so it offers every AI; the tests that need one add a line (`packCopy`).
