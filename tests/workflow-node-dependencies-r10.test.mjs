import assert from 'node:assert/strict';
import test from 'node:test';
import { NODE_DEPENDENCY_LIMITS as limits, projectNodeDependencyCandidates } from '../src/workflows/node-dependencies.ts';

test('operator provisioned Manager map produces exact candidate hints without following patterns or exposing metadata', () => {
  const rows = {
    'https://github.com/sample-org/custom-pack.git': [['Face Detailer (pipe)', 'AlreadyLoaded'], {
      title_aux: 'PRIVATE-TITLE', nodename_pattern: '^VisibleRegex', state: 'installed', path: '/private/operators/notes',
    }],
    'https://github.com/SAMPLE-ORG/CUSTOM-PACK/': [['Face Detailer (pipe)'], {}],
    'other-registry-pack': [['Face Detailer (pipe)'], {}],
    'https://github.com/comfyanonymous/ComfyUI': [['BuiltInNode'], {}],
    'https://untrusted.invalid/private/repo': [['Face Detailer (pipe)', 'KnownButPrivateNode'], {}],
    'https://private-token@github.com/sample-org/not-a-plain-locator': [['Face Detailer (pipe)'], {}],
    'https://github.com/sample-org/custom-pack/tree/main': [['Face Detailer (pipe)'], {}],
    'https://github.com/sample-org/custom-pack?token=metadata': [['Face Detailer (pipe)'], {}],
  };
  const projected = projectNodeDependencyCandidates(['Face Detailer (pipe)', 'VisibleRegexFoo', 'BuiltInNode', 'Face Detailer (pipe)', 'KnownButPrivateNode'], rows);
  assert.deepEqual(projected, {
    source: 'operator_local_manager_map', classCount: 4, rows: [
      { classType: 'Face Detailer (pipe)', candidates: [
        { kind: 'repository_hint', owner: 'sample-org', name: 'custom-pack' },
        { kind: 'registry_id', id: 'other-registry-pack' },
      ], classListed: true },
      { classType: 'VisibleRegexFoo', candidates: [] },
      { classType: 'BuiltInNode', candidates: [], coreListed: true, classListed: true },
      { classType: 'KnownButPrivateNode', candidates: [], classListed: true },
    ],
  });
  for (const marker of ['https://', 'PRIVATE-TITLE', 'private-token', 'installed', '/private', 'AlreadyLoaded'])
    assert.ok(!JSON.stringify(projected).includes(marker), marker);
});

test('missing/malformed source differs from a local map with no exact match', () => {
  for (const value of [undefined, null, [], 'not a parsed mapping', new Map(), { error: 'not a pack map' }]) {
    assert.deepEqual(projectNodeDependencyCandidates(['UnavailableNode'], value), {
      source: 'unavailable', classCount: 1, rows: [{ classType: 'UnavailableNode', candidates: [] }],
    });
  }
  assert.deepEqual(projectNodeDependencyCandidates(['UnavailableNode'], {}), {
    source: 'operator_local_manager_map', classCount: 1, rows: [{ classType: 'UnavailableNode', candidates: [] }],
  });
  assert.deepEqual(projectNodeDependencyCandidates(['UnavailableNode'], {
    'one-valid-row': [['OtherNode', 42], {}], 'wrong-shape': {},
  }), {
    source: 'operator_local_manager_map', classCount: 1, rows: [{ classType: 'UnavailableNode', candidates: [] }], mappingPartial: true,
  });
});

test('projection bounds classified classes and packs without echoing path-shaped class strings', () => {
  const classes = ['/local/source/owner.txt', ...Array.from({ length: 40 }, (_, i) => 'Node' + i)];
  const rows = Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['pack-' + i, [['Node0'], {}]]));
  const projected = projectNodeDependencyCandidates(classes, rows);
  assert.equal(projected.classCount, classes.length);
  assert.equal(projected.rows.length, limits.reportedClasses);
  assert.equal(projected.classListTruncated, true);
  assert.equal(projected.rows[0].candidates.length, limits.candidatesPerClass);
  assert.equal(projected.rows[0].candidatesTruncated, true);
  assert.ok(!JSON.stringify(projected).includes('owner.txt'));
});

test('bounded parser reads only candidate node names, never per-pack descriptive contents', () => {
  let visited = 0;
  const names = new Proxy(Array.from({ length: limits.classesPerPack + 30 }, (_, i) => i === 0 ? 'NeedIt' : 'Ignored'), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) visited++;
      return Reflect.get(target, key, receiver);
    },
  });
  const tuple = [names];
  Object.defineProperty(tuple, 1, { get: () => { throw new Error('Metadata should not be read'); } });
  const projected = projectNodeDependencyCandidates(['NeedIt'], { 'plausible-pack': tuple });
  assert.equal(visited, limits.classesPerPack);
  assert.equal(projected.mappingScanLimited, true);
  assert.deepEqual(projected.rows[0].candidates, [{ kind: 'registry_id', id: 'plausible-pack' }]);
});
