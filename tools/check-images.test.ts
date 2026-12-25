import { describe, expect, it } from 'vitest';
import { findWeakImages, listImages } from './check-images.ts';
import { THIS_REPO, repoWith } from './test-repo.ts';

const RUNTIME = 'gcr.io/distroless/nodejs26-debian13:nonroot';
const DOCKERFILE = `# syntax=docker/dockerfile:1.7
FROM node:26.15.1-bookworm-slim AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
FROM build AS production
FROM ${RUNTIME} AS self-hosted
USER nonroot
FROM ${RUNTIME} AS runtime
USER nonroot
`;

describe('the check of the images', () => {
  it('passes on this repo', () => {
    expect(findWeakImages(THIS_REPO)).toEqual([]);
  });

  it.each([
    ['Dockerfile', /^docker\/dockerfile:/],
    ['Dockerfile', /^node:/],
    ['docker-compose.yml', /^postgres:/],
    ['terraform/modules/gcp/compute/main.tf', /\/zkpay-app:/],
    ['terraform/modules/gcp/cloudbuild/variables.tf', /\btrivy:/],
  ])('knows where %s names its images (%s)', (file, name) => {
    expect(listImages(THIS_REPO)).toContainEqual(
      expect.objectContaining({ file, found: expect.stringMatching(name) as string }),
    );
  });

  it('passes on a build that ships nothing but Node and our code', () => {
    expect(findWeakImages(repoWith({ Dockerfile: DOCKERFILE }))).toEqual([]);
  });

  describe('for the name of an image', () => {
    const PLACES = [
      ['Dockerfile', 'FROM ? AS build\nFROM ' + RUNTIME],
      ['Dockerfile', '# syntax=?\n' + DOCKERFILE.split('\n').slice(1).join('\n')],
      ['docker-compose.yml', 'services:\n  db:\n    image: ?'],
      ['.github/workflows/ci.yml', "jobs:\n  test:\n    services:\n      db:\n        image: '?'"],
      ['terraform/main.tf', 'locals {\n  app_image = "?"\n}'],
      ['terraform/variables.tf', 'variable "scan_image" {\n  type    = string\n  default = "?"\n}'],
    ] as const;

    it.each(
      PLACES.flatMap(([file, content]) =>
        ['redis', 'redis:latest', 'redis:9.1@sha256:abc', 'registry.test:5000/redis'].map(
          (image) => [file, image, content] as const,
        ),
      ),
    )('refuses in %s: %s', (file, image, content) => {
      const root = repoWith({ Dockerfile: DOCKERFILE, [file]: content.replace('?', image) });

      expect(findWeakImages(root)).toEqual([
        { file, line: expect.any(Number) as number, message: `"${image}" needs a version, such as postgres:18.6` },
      ]);
    });

    it.each(PLACES)('accepts a version in %s', (file, content) => {
      const root = repoWith({
        Dockerfile: DOCKERFILE,
        [file]: content.replace('?', 'registry.test:5000/redis:9.1.5-alpine'),
      });

      expect(findWeakImages(root)).toEqual([]);
    });
  });

  it.each([
    ['a stage that ships a whole system', `FROM ${RUNTIME} AS self-hosted`, 'FROM debian:13 AS self-hosted', 5],
    ['a runtime with a shell', `FROM ${RUNTIME} AS runtime`, 'FROM gcr.io/distroless/nodejs26-debian13:debug', 7],
    ['what everything was built with', `FROM ${RUNTIME} AS runtime`, 'FROM production AS runtime', 7],
    ['a process that runs as root', 'USER nonroot\nFROM', 'USER root\nFROM', 6],
    ['packages that nobody pinned', ' --frozen-lockfile', '', 3],
  ])('refuses %s', (_case, from, to, line) => {
    const root = repoWith({ Dockerfile: DOCKERFILE.replace(from, to) });

    expect(findWeakImages(root)).toEqual([
      { file: 'Dockerfile', line, message: expect.any(String) as string },
    ]);
  });

  it('refuses a build with one stage', () => {
    expect(findWeakImages(repoWith({ Dockerfile: 'FROM node:26.15.1\nUSER nonroot\n' }))).toEqual([
      expect.objectContaining({ file: 'Dockerfile', line: 1 }),
    ]);
  });
});
