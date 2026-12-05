import { assert, test } from 'orca/testing';
import { isSafeExternalUrl, sanitizeSvgMarkup } from './sanitize';

test('removes script tags, foreignObject, and inline event handlers', () => {
  const dirty =
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">' +
    '<script>alert(2)</script>' +
    '<foreignObject><div>html</div></foreignObject>' +
    '<text x="10" y="20" onclick="evil()">안녕</text>' +
    '</svg>';

  const clean = sanitizeSvgMarkup(dirty);
  assert.ok(!clean.includes('<script'));
  assert.ok(!clean.includes('<foreignObject'));
  assert.ok(!clean.includes('onload='));
  assert.ok(!clean.includes('onclick='));
  assert.ok(clean.includes('안녕'));
});

test('strips javascript/data-html URIs while keeping data:image and external links safe', () => {
  const dirty =
    '<svg xmlns="http://www.w3.org/2000/svg">' +
    '<a href="javascript:alert(1)"><text>bad</text></a>' +
    '<a href="https://example.com/docs"><text>good</text></a>' +
    '<image href="data:image/png;base64,AAAA" />' +
    '</svg>';

  const clean = sanitizeSvgMarkup(dirty);
  assert.ok(!clean.includes('javascript:'));
  assert.ok(clean.includes('data-external-href="https://example.com/docs"'));
  assert.ok(clean.includes('data:image/png;base64,AAAA'));
});

test('validates safe external URLs', () => {
  assert.equal(isSafeExternalUrl('https://github.com/edwardkim/rhwp'), true);
  assert.equal(isSafeExternalUrl('mailto:user@example.com'), true);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
});

test('scopes internal SVG ids and #id/url(#id) references per page prefix', () => {
  const raw =
    '<svg xmlns="http://www.w3.org/2000/svg">' +
    '<defs>' +
    '<clipPath id="body-clip-3"><rect x="0" y="0" width="100" height="200"/></clipPath>' +
    '<linearGradient id="grad1"><stop offset="0%"/></linearGradient>' +
    '</defs>' +
    '<g clip-path="url(#body-clip-3)"><use href="#grad1" fill="url(#grad1)"/></g>' +
    '</svg>';

  const scoped = sanitizeSvgMarkup(raw, 'p2-');
  assert.ok(scoped.includes('id="p2-body-clip-3"'));
  assert.ok(scoped.includes('id="p2-grad1"'));
  assert.ok(scoped.includes('clip-path="url(#p2-body-clip-3)"'));
  assert.ok(scoped.includes('href="#p2-grad1"'));
  assert.ok(scoped.includes('fill="url(#p2-grad1)"'));
});
