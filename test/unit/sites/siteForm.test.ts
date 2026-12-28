import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPaneSiteForm,
  createSiteForm,
  normalizeSiteForm,
  validateSiteForm,
} from '../../../src/features/sites/siteForm.ts';
import { siteManagerDialogReducer } from '../../../src/features/sites/useSiteManagerDialogState.ts';
import type { SiteManagerDialogState } from '../../../src/features/sites/useSiteManagerDialogState.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

const isValidSiteForm = (form: ReturnType<typeof createSiteForm>) =>
  Object.keys(validateSiteForm(form)).length === 0;

test('connection limit round trips and rejects values without a transfer slot', () => {
  const form = createSiteForm({ id: 'ftp', name: 'FTP', host: 'example.test', maxConnections: 5 });
  assert.equal(form.maxConnections, '5');
  assert.equal(normalizeSiteForm(form).maxConnections, 5);
  for (const maxConnections of ['', '0', '2', '5', '128']) {
    assert.equal(isValidSiteForm({ ...form, maxConnections }), true);
  }
  for (const maxConnections of ['1', '-1', '129', '2.5', 'abc']) {
    assert.equal(isValidSiteForm({ ...form, maxConnections }), false);
  }
  assert.equal(normalizeSiteForm({ ...form, maxConnections: '' }).maxConnections, 0);
});

test('file name encoding round trips for FTP and is dropped for other protocols', () => {
  const form = createSiteForm({ id: 'ftp', name: 'FTP', host: 'example.test', encoding: 'koi8-r' });
  assert.equal(form.encoding, 'koi8-r');
  assert.equal(normalizeSiteForm(form).encoding, 'koi8-r');
  assert.equal(normalizeSiteForm({ ...form, protocol: 'ftps' }).encoding, 'koi8-r');
  assert.equal(normalizeSiteForm({ ...form, protocol: 'sftp' }).encoding, '');
  assert.equal(createSiteForm().encoding, '');
});

test('site form normalization trims persisted fields and preserves secret intent', () => {
  const form = createSiteForm({
    id: 'site-1',
    name: 'Old',
    protocol: 'sftp',
    hasPassword: true,
    parentId: 'folder-1',
  });
  const payload = normalizeSiteForm(
    { ...form, name: '  New  ', host: ' host ', user: ' user ', port: '' },
    'site-1',
  );
  assert.equal(payload.name, 'New');
  assert.equal(payload.host, 'host');
  assert.equal(payload.user, 'user');
  assert.equal(payload.port, 22);
  assert.equal(payload.parentId, 'folder-1');
  assert.equal(payload.password, '');
  assert.equal(payload.removePassword, false);
});

test('normalizeSiteForm emits null port for WebDAV instead of FTP port 21', () => {
  const form = createSiteForm({
    id: 'dav-1',
    name: 'Cloud',
    protocol: 'webdav',
    webdavUrl: 'https://dav.example.test/files',
  });
  const payload = normalizeSiteForm(form, 'dav-1');
  assert.equal(payload.port, null);
});

test('key authentication left over from SFTP does not drop another protocol’s password', () => {
  const secrets = { password: 'typed', keyPassphrase: '' };
  const form = { ...createSiteForm(), name: 'S', host: 'h', useKeyAuth: true, keyPath: 'C:\\key' };
  for (const protocol of ['ftp', 'ftps', 'webdav'] as const) {
    const payload = normalizeSiteForm({ ...form, protocol }, null, secrets);
    assert.equal(payload.password, 'typed');
    assert.equal(payload.useKeyAuth, false);
  }
  const sftp = normalizeSiteForm({ ...form, protocol: 'sftp' }, null, secrets);
  assert.equal(sftp.password, '');
  assert.equal(sftp.useKeyAuth, true);
});

test('openTerminalOnConnect round trips for SFTP and is cleared for other protocols', () => {
  const form = createSiteForm({
    id: 'sftp-1',
    name: 'SFTP',
    protocol: 'sftp',
    host: 'example.test',
    openTerminalOnConnect: true,
  });
  assert.equal(form.openTerminalOnConnect, true);
  assert.equal(normalizeSiteForm(form).openTerminalOnConnect, true);
  for (const protocol of ['ftp', 'ftps', 'webdav'] as const) {
    assert.equal(normalizeSiteForm({ ...form, protocol }).openTerminalOnConnect, false);
  }
  const fromPane = createPaneSiteForm({
    kind: 'remote',
    path: '/srv',
    openTerminalOnConnect: true,
    form: {
      protocol: 'sftp',
      host: 'example.test',
      port: '22',
      webdavUrl: '',
      user: 'alice',
      password: '',
      allowInvalidCert: false,
      allowCleartextAuth: false,
      caCertPath: '',
      useKeyAuth: false,
      keyPath: '',
      keyPassphrase: '',
    },
  });
  assert.equal(fromPane.openTerminalOnConnect, true);
});

test('a missing, null or empty host and user open the editor the same way', () => {
  const forms = [{}, { host: null, user: null }, { host: '', user: '' }].map((fields) =>
    createSiteForm({ id: 's', name: 'S', ...fields } as ManagedSite),
  );
  for (const form of forms) {
    assert.deepEqual(form, forms[0]);
    assert.equal(form.host, '');
    assert.equal(form.user, '');
    assert.equal(isValidSiteForm(form), false);
    assert.equal(normalizeSiteForm(form).host, '');
  }
});

test('site form validation switches its required address by protocol', () => {
  assert.equal(isValidSiteForm({ ...createSiteForm(), name: 'FTP', host: 'example.test' }), true);
  assert.equal(
    isValidSiteForm({ ...createSiteForm(), name: 'DAV', protocol: 'webdav', host: 'ignored' }),
    false,
  );
});

test('site form validation rejects ports outside the TCP range', () => {
  const valid = { ...createSiteForm(), name: 'FTP', host: 'example.test' };
  assert.equal(isValidSiteForm({ ...valid, port: '' }), true);
  assert.equal(isValidSiteForm({ ...valid, port: '1' }), true);
  assert.equal(isValidSiteForm({ ...valid, port: '65535' }), true);
  assert.equal(isValidSiteForm({ ...valid, port: '0' }), false);
  assert.equal(isValidSiteForm({ ...valid, port: '65536' }), false);
  assert.equal(isValidSiteForm({ ...valid, port: 'abc' }), false);
});

test('validateSiteForm reports per-field validation keys for server and local bookmarks', () => {
  assert.deepEqual(validateSiteForm(createSiteForm()), {
    name: 'siteManagerDialog.validation.nameRequired',
    host: 'siteManagerDialog.validation.addressRequired',
  });
  assert.deepEqual(
    validateSiteForm({ ...createSiteForm(), protocol: 'webdav', maxConnections: '1' }),
    {
      name: 'siteManagerDialog.validation.nameRequired',
      webdavUrl: 'siteManagerDialog.validation.addressRequired',
      maxConnections: 'siteManagerDialog.validation.invalidConnections',
    },
  );
  assert.deepEqual(
    validateSiteForm({ ...createSiteForm(), name: 'FTP', host: 'example.test', port: '70000' }),
    { port: 'siteManagerDialog.validation.invalidPort' },
  );
  assert.deepEqual(validateSiteForm({ ...createSiteForm(), kind: 'local' }), {
    name: 'siteManagerDialog.validation.nameRequired',
    localPath: 'siteManagerDialog.validation.localPathRequired',
  });
  assert.deepEqual(
    validateSiteForm({ ...createSiteForm(), kind: 'local', name: 'Work', localPath: 'C:\\Work' }),
    {},
  );
});

test('site manager dialog reducer supports atomic modal transitions and functional updates', () => {
  const initialState: SiteManagerDialogState = {
    form: createSiteForm(),
    error: 'old',
    errors: [{ id: 1, text: 'old' }],
    saving: false,
    pendingDelete: null,
    addingFolder: false,
    addingFolderParentId: null,
    newFolderName: '',
    renamingFolderId: null,
    renameFolderName: '',
    renamingSiteId: null,
    renameSiteName: '',
  };
  const renaming = siteManagerDialogReducer(initialState, {
    type: 'patch',
    value: { renamingFolderId: 'folder-1', error: '' },
  });
  assert.deepEqual(renaming, {
    ...initialState,
    renamingFolderId: 'folder-1',
    error: '',
    errors: [],
  });
  assert.equal(
    siteManagerDialogReducer(renaming, {
      type: 'set',
      key: 'renamingFolderId',
      value: (id: string | null) => `${id}-copy`,
    }).renamingFolderId,
    'folder-1-copy',
  );
});
