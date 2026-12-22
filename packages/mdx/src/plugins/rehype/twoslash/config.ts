import { rendererRich, type TransformerTwoslashOptions } from '@shikijs/twoslash';
import type { Element, ElementContent } from 'hast';
import type { Code } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { defaultHandlers, toHast } from 'mdast-util-to-hast';
import type { ShikiTransformerContextCommon } from 'shiki/types';
import { createTwoslasher } from 'twoslash';
import ts from 'typescript';

import { DEFAULT_LANG, DEFAULT_LANG_ALIASES } from '../shiki-constants.js';
import { createFileSystemTypesCache } from './cache-fs.js';
import {
  createEnvironmentCache,
  createSandboxedTypeScript,
  restrictTwoslasher,
} from './sandbox.js';

export { transformerTwoslash } from '@shikijs/twoslash';

const twoslashCompilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  lib: ['ESNext', 'DOM', 'esnext', 'dom', 'es2020'],
};

let sharedTwoslasher: ReturnType<typeof createTwoslasher> | undefined;

function getSharedTwoslasher(): ReturnType<typeof createTwoslasher> {
  if (!sharedTwoslasher) {
    const tsModule = createSandboxedTypeScript(ts);
    sharedTwoslasher = restrictTwoslasher(
      createTwoslasher({
        tsModule,
        cache: createEnvironmentCache(),
        compilerOptions: { moduleResolution: ts.ModuleResolutionKind.Bundler },
      }),
      tsModule
    );
  }
  return sharedTwoslasher;
}

const sharedTypesCache = createFileSystemTypesCache({ salt: `${ts.version}:sandboxed:isolated` });

function onTwoslashError(err: unknown, code: string, lang: string) {
  console.error(JSON.stringify({ err, code, lang }));
}

function onShikiError(err: unknown, code: string, lang: string) {
  console.error(JSON.stringify({ err, code, lang }));
}

export function getTwoslashOptions(
  { linkMap }: { linkMap: Map<string, string> } = { linkMap: new Map() }
): TransformerTwoslashOptions {
  return {
    onTwoslashError,
    onShikiError,
    // copied fuma's approach for custom popup
    // https://github.com/fuma-nama/fumadocs/blob/dev/packages/twoslash/src/index.ts
    renderer: rendererRich({
      renderMarkdown,
      renderMarkdownInline,
      queryRendering: 'line',
      hast: {
        hoverToken: {
          tagName: 'Popup',
          children(input) {
            for (const rootElement of input) {
              if (!('children' in rootElement)) continue;
              for (const [i, element] of rootElement.children.entries()) {
                if (element.type !== 'text') continue;
                const href = linkMap.get(element.value);
                if (!href) continue;
                const linkProperties = {
                  href,
                  ...(checkIsExternalLink(href) && {
                    target: '_blank',
                    rel: 'noopener noreferrer',
                  }),
                };
                if (rootElement.type === 'element' && rootElement.tagName === 'PopupTrigger') {
                  rootElement.properties = { ...rootElement.properties, ...linkProperties };
                } else {
                  const newElement: ElementContent = {
                    type: 'element',
                    tagName: 'a',
                    properties: linkProperties,
                    children: [{ type: 'text', value: element.value }],
                  };
                  input.splice(i, 1, newElement);
                }
              }
            }
            return input;
          },
        },
        hoverPopup: {
          tagName: 'PopupContent',
        },
        hoverCompose: ({ popup, token }) => [
          popup,
          {
            type: 'element',
            tagName: 'PopupTrigger',
            properties: {},
            children: [token],
          },
        ],
        popupDocs: {
          class: 'prose-sm prose-gray dark:prose-dark twoslash-popup-docs',
        },
        popupTypes: {
          tagName: 'span',
          class: 'mint-twoslash-popover-pre',
          children: (v) => {
            if (v.length === 1 && v[0]?.type === 'element' && v[0]?.tagName === 'pre') return v;

            return [
              {
                type: 'element',
                tagName: 'code',
                properties: {
                  class: 'twoslash-popup-code shiki',
                },
                children: v,
              },
            ];
          },
        },
        popupDocsTags: {
          class: 'prose-sm prose-gray dark:prose-dark twoslash-popup-docs twoslash-popup-docs-tags',
        },
        nodesHighlight: {
          class: 'highlighted-word twoslash-highlighted',
        },
      },
    }),
    langs: ['ts', 'typescript', 'js', 'javascript', 'tsx', 'jsx'],
    explicitTrigger: true,
    twoslasher: getSharedTwoslasher(),
    typesCache: sharedTypesCache,
    twoslashOptions: {
      compilerOptions: twoslashCompilerOptions,
    },
  };
}

/** https://github.com/fuma-nama/fumadocs/blob/2862a10c2d78b52c0a3f479ad21b255cc0031fc9/packages/twoslash/src/index.ts#L121-L150 */
function renderMarkdown(this: ShikiTransformerContextCommon, md: string): ElementContent[] {
  const mdast = fromMarkdown(
    md.replace(/{@link (?<link>[^}]*)}/g, '$1'), // replace jsdoc links
    { mdastExtensions: [gfmFromMarkdown()] }
  );

  return (
    toHast(mdast, {
      handlers: {
        code: (state, node: Code) => {
          if (node.lang) {
            const lang = node.lang.toLowerCase();
            const highlight = (lang: string) =>
              this.codeToHast(node.value, {
                ...this.options,
                transformers: [],
                meta: {
                  __raw: node.meta ?? undefined,
                },
                lang,
              }).children[0] as Element;

            try {
              return highlight(DEFAULT_LANG_ALIASES[lang] ?? lang);
            } catch {
              // shiki throws when the language is unknown or not loaded yet
              return highlight(DEFAULT_LANG);
            }
          }
          return defaultHandlers.code(state, node);
        },
      },
    }) as Element
  ).children;
}

/** https://github.com/fuma-nama/fumadocs/blob/2862a10c2d78b52c0a3f479ad21b255cc0031fc9/packages/twoslash/src/index.ts#L152-L168 */
function renderMarkdownInline(
  this: ShikiTransformerContextCommon,
  md: string,
  context?: string
): ElementContent[] {
  const text = context === 'tag:param' ? md.replace(/^(?<link>[\w$-]+)/, '`$1` ') : md;

  const children = renderMarkdown.call(this, text);
  if (children.length === 1 && children[0]?.type === 'element' && children[0].tagName === 'p')
    return children[0].children;
  return children;
}

export function parseLineComment(line: string): { word: string; href: string } | undefined {
  line = line.trim();
  if (!line.startsWith('//')) return;

  line = line.replace(/^[\/\s]+/, '').trim();
  if (!line.startsWith('@link ') && !line.startsWith('@link:')) return;

  line = line.replace('@link:', '@link ');
  const parts = line.split('@link ')[1];
  if (!parts) return;

  const words = parts.split(' ').filter(Boolean);
  if (words.length === 1 && words[0]) {
    let word = words[0];
    if (word.endsWith(':')) word = word.slice(0, -1);
    const lowercaseWord = word.toLowerCase();
    const href = word.startsWith('#') ? lowercaseWord : `#${encodeURIComponent(lowercaseWord)}`;
    return { word, href };
  } else if (words.length === 2 && words[0] && words[1]) {
    let word = words[0];
    if (word.endsWith(':')) word = word.slice(0, -1);
    const href = words[1];
    if (!href.startsWith('#') && !href.startsWith('https://')) return;
    return { word, href };
  }

  return;
}

type Url = `https://${string}`;
function checkIsExternalLink(href: string | undefined): href is Url {
  let isExternalLink = false;
  try {
    if (href && URL.canParse(href)) isExternalLink = true;
  } catch {}
  return isExternalLink;
}
