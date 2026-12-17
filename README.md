# OVO Parser

A browser-only tool for decoding Gemini / AI Studio cached responses using the text parsing and filtering logic extracted from OVO Cache Companion 1.0.20.

## Use

Open `index.html` or deploy the repository root as a Cloudflare Pages static site. Paste raw response data or import a TXT/JSON file, parse, then copy or export the result.

## Privacy

Parsing runs locally in the browser. The app makes no network requests and does not upload or store pasted content.

## Supported formats

- Gemini candidates response
- AI Studio nested-array wire response
- Function-call response text tuples
- Line-delimited JSON and recoverable partial wire responses
- Segmented JSON (`seg_1`, `seg_2`, ...)

Includes OVO-compatible tag filtering and optional line-break restoration.
