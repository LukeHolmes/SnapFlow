import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guideImageFiles, imageBasename, renderPortableGuideMarkdown } from '../src/shared/guide-markdown';

const guide = {
  title: 'Checkout validation',
  type: 'how_to',
  summary: 'Verify checkout.',
  steps: [
    { order: 1, title: 'Step 1: Open cart', description: 'Click the cart.', capture: { imagePath: '/home/luke/.config/SnapFlow/captures/a1.png', filename: 'Cart' } },
    { order: 2, title: 'Pay [test]', description: '', capture: { imagePath: 'C:\\Users\\luke\\SnapFlow\\b 2.png' } },
    { order: 3, title: 'Done', description: 'Finished.', capture: null },
  ],
};

test('image links are bare filenames, not local absolute paths', () => {
  const md = renderPortableGuideMarkdown(guide);
  assert.ok(md.includes('![Step 1: Open cart](a1.png)'), md);
  assert.ok(!md.includes('/home/luke'), md);
  assert.ok(!md.includes('C:'), md);
});

test('imageDir prefixes links and is normalised', () => {
  const md = renderPortableGuideMarkdown(guide, { imageDir: './images/' });
  assert.ok(md.includes('](images/a1.png)'), md);
});

test('spaces in filenames are encoded and alt text is escaped', () => {
  const md = renderPortableGuideMarkdown(guide);
  assert.ok(md.includes('![Pay \\[test\\]](b%202.png)'), md);
});

test('structure matches the existing export: heading, type, summary, steps, footer', () => {
  const md = renderPortableGuideMarkdown(guide);
  assert.ok(md.startsWith('# Checkout validation\n\n> how to\n\n## Summary\n\nVerify checkout.\n\n## Steps\n\n'));
  assert.ok(md.includes('### Step 1: Open cart'));
  assert.ok(md.includes('Add instructions for this step.'));
  assert.ok(md.endsWith('---\n\nGenerated with SnapFlow.'));
});

test('steps without an image have no image line', () => {
  const md = renderPortableGuideMarkdown(guide);
  const done = md.slice(md.indexOf('### Step 3'));
  assert.ok(!done.includes('!['));
});

test('imageBasename handles POSIX, Windows and empty paths', () => {
  assert.equal(imageBasename('/a/b/c.png'), 'c.png');
  assert.equal(imageBasename('C:\\a\\c.png'), 'c.png');
  assert.equal(imageBasename(''), '');
});

test('guideImageFiles lists referenced images once, in order', () => {
  assert.deepEqual(guideImageFiles({ ...guide, steps: [...guide.steps, guide.steps[0]] }), ['a1.png', 'b 2.png']);
});
