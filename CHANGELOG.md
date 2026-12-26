# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-26

### Features

- **web**: Add repository and blog links to sidebar (RYA-32) ([7529567](https://github.com/ryanzen9/Davora/commit/7529567101f20d67500c035ad651b0a26eb96c0d))
- **upload**: Add progress bars and intermediate states for web uploads (RYA-29) ([cacc583](https://github.com/ryanzen9/Davora/commit/cacc583239b0a37314f7b958939988e7da97b715))
- **public**: Expose selected files through a read-only public REST API (RYA-31) ([738a6b6](https://github.com/ryanzen9/Davora/commit/738a6b6537824091c936f3f470492d6c556f1b6a))
- **standalone**: Serve Davora with Node.js, SQLite and disk storage (RYA-46) ([762c9e1](https://github.com/ryanzen9/Davora/commit/762c9e1ca3afff1f1601bdc9f0f90531aa4fc113))
- **workerd**: Run the Worker locally with persistent D1 and R2 (RYA-47) ([3f5a297](https://github.com/ryanzen9/Davora/commit/3f5a2975d0594cc586d7d68ccdec854b124c3c34))
- **compose**: Bootstrap persistent Standalone and workerd HTTPS services (RYA-48) ([5f1943c](https://github.com/ryanzen9/Davora/commit/5f1943c3a74500cf1e8c1998ce7d35a7dbb87297))
- **release**: Ship multi-arch GHCR images and native Linux quick starts (RYA-49) ([28b98a2](https://github.com/ryanzen9/Davora/commit/28b98a28860f679087b78dc599075ee4ec9ee10a))

### Bug Fixes

- **upload**: Address review feedback on progress states and dialog guards (RYA-29) ([a584acb](https://github.com/ryanzen9/Davora/commit/a584acbc3aa5ae0305c7f7712447fdb5371b7a1e))
- **public**: Address review findings on range handling and publish batching (RYA-31) ([8604f19](https://github.com/ryanzen9/Davora/commit/8604f191a12f67b65cd80b96ee2ac0facdd2152a))
- **standalone**: Handle long transfers, cancellation and storage cleanup (RYA-46) ([bf27ac3](https://github.com/ryanzen9/Davora/commit/bf27ac3a2ffc4cd01a86d599bd99e4a4c9660325))
- **workerd**: Validate startup, share migration parsing and bound shutdown (RYA-47) ([6a40ea0](https://github.com/ryanzen9/Davora/commit/6a40ea089d099bedba33934cc6f0d934fd0046be))

### Refactoring

- **runtime**: Abstract runtime and storage interfaces for Cloudflare baseline (RYA-43) ([28eacfc](https://github.com/ryanzen9/Davora/commit/28eacfc9db87c27a832396b67e1b71b5445c1f84))

### Documentation

- Compare Standalone, workerd and Cloudflare deployment paths ([19fbe3a](https://github.com/ryanzen9/Davora/commit/19fbe3a0be5b7ca89eb07f85e709d1221e3c9cb8))
## [0.1.0] - 2026-12-26

### Features

- **auth**: Implement Davora access control (RYA-3) ([a56767a](https://github.com/ryanzen9/Davora/commit/a56767adc7e16b152966ecb4ac7baaae5bb32454))
- **webdav**: Implement core resource operations (RYA-4) ([949a1fd](https://github.com/ryanzen9/Davora/commit/949a1fdb608c07ba50831094ea700c281770c7e4))
- **sync**: Transactional changes and conditional conflicts (RYA-5) ([c1396ef](https://github.com/ryanzen9/Davora/commit/c1396ef1162859df217cb74f9fb6b7d76b80e6a0))
- **auth**: Initialize instance and add browser sessions (RYA-7) ([98b8203](https://github.com/ryanzen9/Davora/commit/98b8203287f49be3ee9dacf12953c20c7c74746a))
- **api**: Add user and device credential management (RYA-8) ([0cef636](https://github.com/ryanzen9/Davora/commit/0cef6367140ac01630c0b56b4da93f18fcee6c80))
- **auth**: Add global directory grants and stable scopes (RYA-9) ([f36c0a2](https://github.com/ryanzen9/Davora/commit/f36c0a2a51ce5a97d8580ca6320f3e272c145117))
- **api**: Unify file and directory resource management (RYA-10) ([a32d96c](https://github.com/ryanzen9/Davora/commit/a32d96c7423b3c1f6317af788f1101087b04ae20))
- **api**: System health and atomic quota accounting (RYA-11) ([c8e2a5b](https://github.com/ryanzen9/Davora/commit/c8e2a5bd1d1f77307775c835f53e09cbcee9a630))
- **web**: Add OpenAPI-typed mock Bento workspace (RYA-13) ([ad4114c](https://github.com/ryanzen9/Davora/commit/ad4114c91b2ec766e36ac899c37efa7523a6488f))
- **web**: Establish typed live API client and session contract (RYA-14) ([fd4953e](https://github.com/ryanzen9/Davora/commit/fd4953e7ebff205bf8f9bbfaae6d76b68224bb62))
- **web**: Connect setup, session and same-origin Worker assets (RYA-14) ([570b306](https://github.com/ryanzen9/Davora/commit/570b3063e306fb201d9b1c606de4fe54c13ba0b8))
- **web**: Connect system health and audit to management API (RYA-17) ([4a73e8d](https://github.com/ryanzen9/Davora/commit/4a73e8de31c9c4163c33b5cb7d41321d6ea946de))
- **web**: Connect files workspace to live resource API (RYA-15) ([dea22c2](https://github.com/ryanzen9/Davora/commit/dea22c200188d9381ff291137a3c84d0d044d8d0))
- **web**: Connect live users, grants and credentials (RYA-16) ([b3751d5](https://github.com/ryanzen9/Davora/commit/b3751d583458a2162b034d14d3a6c76c6d810cd5))
- Add globally scoped file category shortcuts (RYA-18) ([13f48a2](https://github.com/ryanzen9/Davora/commit/13f48a25f4ac858f97c273f4a1521f419bc0747c))
- **deploy**: Verify instance bindings and migrate D1 before publishing (RYA-21) ([b3976c6](https://github.com/ryanzen9/Davora/commit/b3976c6be2374e78435fa3ca320a39c3af8f9bd9))
- **observability**: Enable Workers Logs in cf configuration ([4c7035a](https://github.com/ryanzen9/Davora/commit/4c7035a9d0d9527f5e3a977b82a534c361712423))
- **upload**: Support 64 MiB buffered uploads, quota pre-check and clearer errors (RYA-27) ([7dc41c2](https://github.com/ryanzen9/Davora/commit/7dc41c2434ef42ded156a7b1acf65273f3aaa5a9))
- **preview**: Add read-only Web file quick preview (RYA-28) ([3c7f961](https://github.com/ryanzen9/Davora/commit/3c7f961549666f8a8c9544ea85e696979ffada0b))

### Bug Fixes

- **api**: Paginate credential history (RYA-8) ([d8dc061](https://github.com/ryanzen9/Davora/commit/d8dc061db5550763c85dec43bef544e0bacc66b2))
- **api**: Reject partial REST file uploads ([fc74bad](https://github.com/ryanzen9/Davora/commit/fc74badb8b484869c2a8cdd3ba0e641535b8578f))
- **quota**: Validate net usage for copy overwrites ([7ffaeb3](https://github.com/ryanzen9/Davora/commit/7ffaeb31de7b50eeeef8dd008e121f3147a080b3))
- **web**: Keep mock grants aligned with resource paths ([9845d7d](https://github.com/ryanzen9/Davora/commit/9845d7d9809ce3149b998d31d0b2aa2d03e88722))
- **web**: Stabilize live file table rows across query renders ([48fd4c6](https://github.com/ryanzen9/Davora/commit/48fd4c68cfe3e777ffa049c5a0c9d9f2d40e2d72))
- **web**: Prevent query retry from submitting enclosing forms ([fe12752](https://github.com/ryanzen9/Davora/commit/fe1275213c844591b41ff0985ce68e298967a125))
- **web**: Reset category navigation on sign-in and pluralize counts ([aaf8335](https://github.com/ryanzen9/Davora/commit/aaf8335fc4eae7b64f9d0e05633ce1dc5f5a0fa1))
- **auth**: Restart workspace navigation on successful login ([839bc6e](https://github.com/ryanzen9/Davora/commit/839bc6e4030be3de072c04120ba096767190bc0a))
- **webdav**: Negotiate native read-write mounts and harden locks ([5b7594d](https://github.com/ryanzen9/Davora/commit/5b7594da8cd8f86100cd225e8afda63eaa715960))
- **webdav**: Preserve XML character-reference whitespace ([66dac62](https://github.com/ryanzen9/Davora/commit/66dac62b9f4cb2312d473bafb2ca0fbb34020909))
- **web**: Align responsive workspace and controls with design specs (RYA-19) ([d6d447d](https://github.com/ryanzen9/Davora/commit/d6d447dc4e237cd7c1e346f32b0a8465fcc3b1ea))
- **web**: Separate sidebar hover states and contain collapsed labels (RYA-19) ([f5ab1f2](https://github.com/ryanzen9/Davora/commit/f5ab1f2dbfa3adcac589ca08ff075df87a8637fd))
- **gitignore**: Add workspace directory to ignore list ([cd6c298](https://github.com/ryanzen9/Davora/commit/cd6c298ba0262b61bae9befed739796d898f0d96))
- **deploy**: Disable public fallback for confirmed custom domains (RYA-21) ([5497c4b](https://github.com/ryanzen9/Davora/commit/5497c4b4c42980a297449e54ad98e6f47bc90e1d))
- **deploy**: Verify local cf login and support protected health checks (RYA-21) ([1828197](https://github.com/ryanzen9/Davora/commit/1828197d44efff70687f8668f9c950c32aadf962))
- **upload**: Address review findings on buffer budget and conflict guidance (RYA-27) ([2e03b0a](https://github.com/ryanzen9/Davora/commit/2e03b0af7ea14f364f27e684a4a1dd6b37a6f0b4))
- **preview**: Address review findings on version pinning, media cleanup and reload state (RYA-28) ([6b5327a](https://github.com/ryanzen9/Davora/commit/6b5327a8bf83c838cfc34fb623d7e3cab3f7aed2))

### Refactoring

- **web**: Lazy-load live workspace modules and remove mock session provider ([55faaeb](https://github.com/ryanzen9/Davora/commit/55faaebc10da9d609d01bc81413af1f00f7bfddd))

### Documentation

- **api**: Publish management OpenAPI and integration checks (RYA-12) ([6888edc](https://github.com/ryanzen9/Davora/commit/6888edcef3fd2a56e9f28377b113d19bd6cdf06e))
- **web**: Document live HTTPS frontend and route verification ([d5a241f](https://github.com/ryanzen9/Davora/commit/d5a241fd46426f2b89f16fbbbdaf24236c69123a))
- **guides**: Document setup, operations and DAV behavior (RYA-23) ([1371cca](https://github.com/ryanzen9/Davora/commit/1371cca172931fef4b9b4d5c4dfd30634eb3a921))
- **deploy**: Record verified OAuth and Access workflow (RYA-23) ([7948c27](https://github.com/ryanzen9/Davora/commit/7948c27d9f93b7795591b417c0dcc5ca0a5cc2d8))
- **readme**: Introduce bilingual Davora homepage and local product screenshot (RYA-24) ([0bfbc9f](https://github.com/ryanzen9/Davora/commit/0bfbc9f60b52ec7298416ab73551a1d12a8cfa5f))
- Add Chinese name 达坞, pronunciation and etymology ([d24ef07](https://github.com/ryanzen9/Davora/commit/d24ef07c848da90e3401460ea0bc3e302b1bee78))

### Build & CI

- **cloudflare**: Migrate Davora from Wrangler to cf CLI (RYA-20) ([2a494b7](https://github.com/ryanzen9/Davora/commit/2a494b72bc41e2dabfe5472a01741937e516320d))
- **release**: Add tag-triggered release workflow and prepare 0.1.0 (RYA-26) ([983466d](https://github.com/ryanzen9/Davora/commit/983466d6b9be8b01af025e59c5c6c940a3b90d5a))

### Testing

- **web**: Verify typed error handling and UTC formatting ([e300f75](https://github.com/ryanzen9/Davora/commit/e300f75c38738428b3fb834ec4e42d930c132ad3))
- **ci**: Verify same-origin HTTPS UI routes and management API ([95e70e8](https://github.com/ryanzen9/Davora/commit/95e70e88e7c3e9a195e8946eb4734d088e102639))

### Miscellaneous

- Establish repository baseline ([d4accd2](https://github.com/ryanzen9/Davora/commit/d4accd27d0b822bb7d49516701a86617f5ddf885))
- Initialize Davora Worker and development tooling (RYA-2) ([e5bdea2](https://github.com/ryanzen9/Davora/commit/e5bdea2a156685b03771d1e6011da011f0cbe90d))
- **api**: Include RYA-8 pagination fix ([10ce4ae](https://github.com/ryanzen9/Davora/commit/10ce4ae8c2929aba3cb94bc2e1b655f083b89699))
- **api**: Include RYA-10 partial upload fix ([119c4af](https://github.com/ryanzen9/Davora/commit/119c4afef0144f758136c1d3bea839c64497420f))
- **api**: Include net quota validation fix ([28ccd78](https://github.com/ryanzen9/Davora/commit/28ccd78e8bee1e63235a285b9764b12657498af7))
- **cloudflare**: Remove obsolete Wrangler exclusions and setup notes (RYA-20) ([b7ee310](https://github.com/ryanzen9/Davora/commit/b7ee3102e1d6e9df5e5f3d91e3e33417a1566a7e))
- **community**: Adopt MIT and add contribution and security guidance (RYA-22) ([dfd4855](https://github.com/ryanzen9/Davora/commit/dfd48550e2a5b6eddb5b25d232afa9508cc825ee))
- **ci**: Verify automatic deployment trigger ([3391da4](https://github.com/ryanzen9/Davora/commit/3391da4ff06e991a8559faeaf126920f3f7948b7))
