package hubuserscript

import _ "embed"

// Template is the build-time userscript with deployment placeholders. Release
// images replace this file with the Vite build; the HTTP handler substitutes
// the instance origin, version, and update URL at request time.
//
//go:embed dist/hub-companion.user.js
var Template []byte
