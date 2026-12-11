// Files the dev server must never serve. A configured `server.fs.deny` replaces Vite's own
// list, so that list is repeated here (fs-deny.test.ts fails if Vite's grows). The agent
// transcripts sit under the project in `node_modules/.open-slide/`, which `server.fs.allow`
// covers, and the agent routes' member checks do not apply to static serving. The pattern
// also covers the `.tmp` file each snapshot is written through.
export const FS_DENY = [
  '.env',
  '.env.*',
  '*.{crt,pem,key,p12,pfx,cer,der}',
  '.npmrc',
  '.yarnrc.yml',
  '**/.git/**',
  '**/.open-slide/agent-sessions*',
  '**/.open-slide-retired/**',
  '**/.open-slide-stage-*/**',
];
