# Notices

Racedrill is licensed under the Apache License, Version 2.0 (see LICENSE).
Copyright 2026 velutinous.

## Third-party software

Racedrill's only runtime dependency is distributed under its own licence:

| Package | Version | Licence | Source |
|---|---|---|---|
| yaml | 2.9.1 | ISC | https://github.com/eemeli/yaml |

ISC licence text for `yaml`:

```
Copyright Eemeli Aro <eemeli@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

Development-only dependencies (TypeScript, Apache-2.0; @types/node, MIT) are
not shipped in the package.

The HTTP/1.1 last-byte synchronisation technique is described in public
research by James Kettle (PortSwigger, 2023); no code from that work is used.
