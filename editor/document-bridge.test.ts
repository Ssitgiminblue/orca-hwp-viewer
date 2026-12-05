import { assert, mockEditorHost, test } from 'orca/testing';
import { startDocumentBridge } from './document-bridge';

test('loads binary HWPX bytes without marking dirty until committed', async () => {
  const initial = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
  const host = mockEditorHost({ bytes: initial }, { fileType: 'hwpx' });
  const bridge = await startDocumentBridge({ debounceMs: 10 });

  assert.equal(bridge.current.fileType, 'hwpx');
  assert.deepEqual(Array.from(bridge.current.bytes), Array.from(initial));
  assert.equal(host.edits.length, 0);

  const edited = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7]);
  bridge.commitChange(edited, 'hwpx');
  await host.flush();

  assert.equal(host.edits.length, 1);
  assert.deepEqual(Array.from(host.bytes ?? []), Array.from(edited));

  bridge.dispose();
  host.dispose();
});

test('notifies external replacement and ignores commits when readOnly', async () => {
  const initial = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
  const host = mockEditorHost({ bytes: initial }, { fileType: 'hwpx', readOnly: true });
  const bridge = await startDocumentBridge({ debounceMs: 10 });

  let replacedBytes: Uint8Array | null = null;
  bridge.onExternalReplace((next) => {
    replacedBytes = next.bytes;
  });

  bridge.commitChange(new Uint8Array([1, 2, 3, 4]), 'hwpx');
  await host.flush();
  assert.equal(host.edits.length, 0);

  const outside = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 5, 6]);
  host.replace(outside);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.ok(replacedBytes !== null);
  assert.deepEqual(Array.from(replacedBytes), Array.from(outside));

  bridge.dispose();
  host.dispose();
});
