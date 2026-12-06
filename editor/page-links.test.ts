import { assert, test } from 'orca/testing';
import { resolvePageLink } from './page-links';

const point = { pageIndex: 2, x: 40, y: 60 };

test('resolvePageLink includes the cell path and picks the link at the hit offset', () => {
  const cellPath = [{ cellIdx: 1 }];
  let context = '';
  const url = resolvePageLink({
    hitTest: () => JSON.stringify({ sectionIndex: 1, paragraphIndex: 7, cellParaIndex: 0, charOffset: 4, cellPath }),
    getHyperlinkContext: (target) => {
      context = target;
      return JSON.stringify({ links: [
        { start: 0, end: 3, url: 'https://example.org/first' },
        { start: 4, end: 6, uri: 'https://example.org/second' }
      ] });
    }
  }, point);
  assert.deepEqual(JSON.parse(context), { section: 1, para: 0, charOffset: 4, cellPath });
  assert.equal(url, 'https://example.org/second');
});

test('resolvePageLink safely handles malformed hit data and internal links', () => {
  const getHyperlinkContext = () => JSON.stringify({ links: [{ start: 0, end: 5, uri: '#part' }] });
  for (const hit of ['{', '{}']) {
    assert.equal(resolvePageLink({ hitTest: () => hit, getHyperlinkContext }, point), null);
  }
});

test('resolvePageLink uses strict half-open [start, end) span matching without fallback', () => {
  const getHyperlinkContext = () =>
    JSON.stringify({ links: [{ start: 3, end: 7, uri: 'https://example.org/span' }] });
  const hitAt = (charOffset: number) =>
    resolvePageLink(
      {
        hitTest: () => JSON.stringify({ sectionIndex: 0, paragraphIndex: 0, charOffset }),
        getHyperlinkContext
      },
      point
    );

  assert.equal(hitAt(0), null);
  assert.equal(hitAt(2), null);
  assert.equal(hitAt(3), 'https://example.org/span');
  assert.equal(hitAt(6), 'https://example.org/span');
  assert.equal(hitAt(7), null);
  assert.equal(hitAt(10), null);
});
