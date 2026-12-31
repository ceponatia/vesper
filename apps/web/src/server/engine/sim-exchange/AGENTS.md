# Worlds narration

For character reads, follow
[ADR 002](../../../../../../docs/decisions/002-world-character-copies.md).
Narration must use the world's independent copy, including any changes
manually imported into that world. The live Library read in
`loadSimPrimaryProfile` is an implementation gap. Do not expand that
dependency or use the Library as a fallback.
