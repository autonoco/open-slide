---
'@open-slide/core': patch
---

Scan every app file and slide for dependencies at dev server start, so an installed core no longer reloads the page on first load while Vite optimizes dependencies it found late.
