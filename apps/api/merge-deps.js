const fs = require('fs');
const path = require('path');

// Load root package.json
const rootPkgPath = 'package.json';
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf-8'));

// Load apps/api/package.json
const apiPkgPath = path.join('apps', 'api', 'package.json');
const apiPkg = JSON.parse(fs.readFileSync(apiPkgPath, 'utf-8'));

// Merge dependencies from apps/api into root
if (apiPkg.dependencies) {
  rootPkg.dependencies = {
    ...rootPkg.dependencies,
    ...apiPkg.dependencies,
  };
}

// Write updated root package.json
fs.writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2));