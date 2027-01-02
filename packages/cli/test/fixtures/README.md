# Public pricing response fixture

`pricing-rules-public-20261010.json` matches the anonymous full response fixture
in the MCP repository, captured on 2026-10-10 at 06:52 UTC from
`https://api.evolink.ai/v1/catalog/pricing-rules?view=full`.

The CLI tests refresh only cache validity and check that the generated shared
parser preserves all public media rules without accessing credentials. These
rules are configuration references, not account quotes or final budget caps.

# Usage-billed media policies

`pricing-rules-usage-20261023.json` is the same snapshot as in the MCP repository:
nine anonymous full rules captured on 2026-10-23 at 12:47 UTC from
`https://api.evolink.ai/v1/catalog/pricing-rules?view=full`. The CLI tests use
`seedance-2.0-mini-reference-to-video` (billed by the input video length) to
check that an estimate short of usage saves no quote and names the CLI option
that gives it.

# Token-billed media policies

`pricing-rules-token-billed-20261031.json` holds five anonymous full rules from
`https://api.evolink.ai/v1/catalog/pricing-rules?view=full`, read on 2026-10-31
at 15:58 UTC: `gpt-image-1.5`, `gpt-image-2`, `gpt-image-2.5-flare` and
`gpt-image-2.5-sunburst`, and `gemini-omni-flash-text-to-video`. All five get a
reference price from the input (Gemini Omni Flash since evolink-mcp 01ed943). The
GPT Image rules are the same as the MCP repository's
`pricing-rules-gpt-image-20261031.json`.

`pricing-rules-gpt-image-26-20261107.json` is the MCP repository's file of the
same name: the anonymous full rules of `gpt-image-2.6-flare` and
`gpt-image-2.6-sunburst`, read on 2026-11-07 at 07:03 UTC.

`pricing-rules-omni-20261107.json` is the MCP repository's file of the same name:
the anonymous full rules of the fifteen Gemini Omni Flash video models, read on
2026-11-07 at 14:26 UTC. The CLI tests use the Gemini Omni 1.2 edit and upscale
rules for the price at each input resolution.

`pricing-rules-qwen-tts-20261108.json` is the MCP repository's file of the same
name: the anonymous full rule of `qwen-audio-3.1-tts-flash`, read on 2026-11-08 at
15:55 UTC, which gets a reference price from its text since evolink-mcp 9e31094.

`pricing-rules-tts-20261014.json` holds one rule of the MCP repository's
`pricing-rules-public-20261014.json` (read on 2026-10-14, meta.updated_at 14:41:59
UTC): `qwen-audio-3.1-tts-flash`, billed only by input and output token counts the
request cannot give. Since that model gets a reference price, the CLI tests publish
this rule for `qwen3-tts-vd`, which has none, for an estimate short of token usage.

# Quotes saved by 0.21.0

`audio-only-quotes-20261228.json` holds two public rules of 2026-12-28 and the quote files
CLI 0.21.0 wrote for reference-to-video inputs with an audio, `--media-seconds` or only
`input_seconds` in `--pricing-parameters`, and no video, against a local gateway: not
submitted, submitted in part, and with an offer for the remaining inputs. The tests replay
them to check an upgrade with open quotes. They hold no real account, task or media.

# Quotes saved by 0.22.0

`default-duration-quotes-20261230.json` holds two public rules of 2026-12-30 and the quote
files CLI 0.22.0 wrote for reference-to-video inputs without a duration, with
`output_seconds` in `--pricing-parameters`, against a local gateway: 3 seconds, not
submitted and submitted in part; and 5 seconds (`same_price`), not submitted. The tests
replay them to check an upgrade with open quotes. They hold no real account, task or media.

# MAGI-2.5

`pricing-rules-magi-25-20261230.json` is the MCP repository's file of the same name: the
anonymous full rules of the three MAGI-2.5 video models, read on 2026-12-30.

# HappyHorse 1.1 and HappyWan 1.0 Prime

`pricing-rules-happy-20270102.json` is the MCP repository's file of the same name: the
anonymous full rules of the three HappyHorse 1.1 and the five HappyWan 1.0 Prime video models,
read on 2027-01-02.
