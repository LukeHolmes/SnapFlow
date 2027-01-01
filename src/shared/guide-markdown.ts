/**
 * Portable Markdown export for step guides.
 *
 * The current export in the main process writes each step image as its local
 * absolute path, e.g. ![Step](/home/user/.config/SnapFlow/captures/abc.png),
 * so the images break as soon as the Markdown is pasted into Notion, Jira or
 * a README, or opened on another machine.
 *
 * This renderer writes image links relative to the Markdown file instead:
 *   - a bare filename by default (images saved next to the .md file), or
 *   - a folder prefix such as "images/".
 * Pure and local; no Electron or filesystem access.
 */

export interface GuideMarkdownStep {
  order: number;
  title: string;
  description: string;
  capture?: { imagePath?: string | null; filename?: string | null } | null;
}

export interface GuideMarkdownInput {
  title: string;
  type: string;
  summary: string;
  steps: GuideMarkdownStep[];
}

export interface GuideMarkdownOptions {
  /** Folder for image links, relative to the Markdown file. Default: same folder. */
  imageDir?: string;
}

/** Last path segment of a POSIX or Windows path. */
export function imageBasename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function escapeAlt(value: string): string {
  return value.replace(/[\\\[\]()`]/g, '\\$&');
}

/** Percent-encode characters that break Markdown link targets. */
function encodeTarget(value: string): string {
  return value.replace(/[\s()<>]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

function normaliseDir(dir: string | undefined): string {
  if (!dir) return '';
  const trimmed = dir.replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '');
  return trimmed ? trimmed + '/' : '';
}

export function renderPortableGuideMarkdown(guide: GuideMarkdownInput, opts: GuideMarkdownOptions = {}): string {
  const typeLabel = guide.type.replace(/_/g, ' ');
  const dir = normaliseDir(opts.imageDir);
  const lines = [
    '# ' + guide.title,
    '',
    '> ' + typeLabel,
    '',
    '## Summary',
    '',
    guide.summary || 'Add a short summary of this guide.',
    '',
    '## Steps',
    '',
  ];

  for (const step of guide.steps) {
    const imagePath = step.capture?.imagePath ?? '';
    const name = imageBasename(imagePath) || (step.capture?.filename ?? '');
    lines.push('### Step ' + step.order + ': ' + step.title.replace(/^Step \d+:\s*/i, ''));
    lines.push('');
    if (name) {
      lines.push('![' + escapeAlt(step.title) + '](' + encodeTarget(dir + name) + ')');
      lines.push('');
    }
    lines.push(step.description || 'Add instructions for this step.');
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('Generated with SnapFlow.');
  return lines.join('\n');
}

/** Image files a portable export refers to, in step order, without duplicates. */
export function guideImageFiles(guide: GuideMarkdownInput): string[] {
  const seen = new Set<string>();
  for (const step of guide.steps) {
    const name = imageBasename(step.capture?.imagePath ?? '') || (step.capture?.filename ?? '');
    if (name) seen.add(name);
  }
  return [...seen];
}
