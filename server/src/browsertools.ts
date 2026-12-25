// The tools an agent gets for driving the project's Browser tab.
//
// They act on the same page the user sees in that tab, so the user can watch and take over.
// Looking (screenshot, read, console) needs no approval; acting goes through the normal
// approval flow of the agent's tab.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { BrowserPage } from './browser.js';
import type { PageProblem } from './protocol.js';
import { failed, text, type ToolSet } from './toolset.js';

export const BROWSER_SERVER = 'browser';
const name = (t: string) => `mcp__${BROWSER_SERVER}__${t}`;

/** Tools that only look at the page; they are allowed without asking. */
export const BROWSER_READ_ONLY = new Set([name('screenshot'), name('read_page'), name('console'), name('problems')]);

const INSTRUCTIONS = [
  'These tools drive a real browser that runs on the development machine and is shown live to the user in a Browser tab.',
  'It can open http://localhost addresses of apps running on that machine, as well as public sites.',
  'Use read_page to get the page text and a numbered list of clickable elements, then click or type by number.',
  'Use screenshot when layout or appearance matters. Element numbers are only valid until the page changes; read again after navigating.',
].join(' ');

export const problemText = (p: PageProblem): string =>
  [
    p.text,
    p.url && !p.text.includes(p.url) ? `${p.method} ${p.url} answered ${p.status}` : '',
    p.fix ? `XCiteDB says: ${p.fix}` : '',
    p.body && !p.fix ? `The answer: ${p.body}` : '',
    p.then ? `The page then failed with: ${p.then}` : '',
    p.logs?.length ? `The function ${p.fn} logged:\n${p.logs.map((l) => `  ${l}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');

export function browserTools(getPage: () => Promise<BrowserPage>): ToolSet {
  /** Runs an action, waits for the page to settle, and reports where the browser is. */
  const act = async (what: (p: BrowserPage) => Promise<unknown>) => {
    try {
      const p = await getPage();
      await what(p);
      await p.settled();
      return text(`Done. The browser is at ${p.state.url}${p.state.title ? ` ("${p.state.title}")` : ''}.`);
    } catch (err) {
      return failed(err);
    }
  };

  return {
    name: BROWSER_SERVER,
    version: '1.0.0',
    instructions: INSTRUCTIONS,
    tools: [
      tool(
        'navigate',
        'Open an address in the Browser tab. For an app under development use its localhost address, such as http://localhost:3000.',
        { url: z.string().describe('The address to open. http and https only.') },
        ({ url }) => act((p) => p.navigate(url)),
      ),
      tool('back', 'Go back one page in the Browser tab history.', {}, () => act((p) => p.history(-1))),
      tool('reload', 'Reload the page in the Browser tab.', {}, () => act((p) => p.reload())),
      tool(
        'screenshot',
        'Take a picture of the page as it looks now in the Browser tab.',
        {},
        async () => {
          try {
            const p = await getPage();
            const shot = await p.screenshot(60, true);
            return {
              content: [
                { type: 'image' as const, data: shot.data, mimeType: 'image/jpeg' },
                { type: 'text' as const, text: `${shot.width}x${shot.height} pixels, at ${p.state.url}. Coordinates for click start at the top left.` },
              ],
            };
          } catch (err) {
            return failed(err);
          }
        },
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'read_page',
        'Read the page in the Browser tab: its address, title, visible text, and a numbered list of the elements that can be clicked or typed into.',
        {},
        async () => {
          try {
            const p = await getPage();
            const r = await p.read();
            return text(
              [
                `Address: ${r.url}`,
                `Title: ${r.title}`,
                `Scrolled: ${r.scroll} pixels`,
                '',
                'Elements (use the number with click or type):',
                r.elements.length ? r.elements.join('\n') : '(none)',
                '',
                'Text:',
                r.text + (r.cut ? '\n… (the rest of the text is cut)' : ''),
              ].join('\n'),
            );
          } catch (err) {
            return failed(err);
          }
        },
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'click',
        'Click in the Browser tab: an element by its number from read_page, the first element showing some text, or a point from a screenshot.',
        {
          element: z.number().int().positive().optional().describe('Element number from the last read_page.'),
          text: z.string().optional().describe('Visible text of the link or button to click.'),
          x: z.number().optional().describe('Horizontal position in screenshot pixels; use with y.'),
          y: z.number().optional(),
        },
        ({ element, text: label, x, y }) =>
          act((p) => {
            if (element !== undefined) return p.clickElement({ ref: element });
            if (label) return p.clickElement({ text: label });
            if (x !== undefined && y !== undefined) return p.clickAt(x, y);
            throw new Error('say what to click: element, text, or x and y');
          }),
      ),
      tool(
        'type',
        'Type text in the Browser tab, into the element with the given number (it is clicked first) or into whatever has focus.',
        {
          text: z.string(),
          element: z.number().int().positive().optional().describe('Element number from the last read_page.'),
          clear: z.boolean().optional().describe('Replace what the field holds instead of adding to it.'),
          submit: z.boolean().optional().describe('Press Enter afterwards.'),
        },
        ({ text: typed, element, clear, submit }) =>
          act(async (p) => {
            if (element !== undefined) await p.clickElement({ ref: element });
            if (clear) {
              await p.press('Control+a');
              await p.press('Delete');
            }
            await p.insertText(typed);
            if (submit) await p.press('Enter');
          }),
      ),
      tool(
        'press_key',
        'Press a key or shortcut in the Browser tab, such as Enter, Escape, Tab, ArrowDown, or Control+a.',
        { key: z.string() },
        ({ key }) => act((p) => p.press(key)),
      ),
      tool(
        'scroll',
        'Scroll the page in the Browser tab.',
        { down: z.number().describe('Pixels to scroll down; negative scrolls up. A screen is about 700.') },
        ({ down }) => act((p) => p.mouse({ kind: 'wheel', x: 400, y: 300, dy: down })),
      ),
      tool(
        'evaluate',
        'Run a JavaScript expression in the page shown in the Browser tab and return its value.',
        { expression: z.string() },
        async ({ expression }) => {
          try {
            const p = await getPage();
            const value = await p.evaluate(expression);
            const out = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
            return text((out ?? 'undefined').slice(0, 20_000));
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'console',
        'Show what the page in the Browser tab wrote to its console, including uncaught errors.',
        {},
        async () => {
          try {
            const p = await getPage();
            return text(p.console.length ? p.console.slice(-100).join('\n') : 'The console is empty.');
          } catch (err) {
            return failed(err);
          }
        },
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'problems',
        'Show what went wrong on the page in the Browser tab since it was loaded: requests that failed, with what the server answered, and uncaught errors.',
        {},
        async () => {
          try {
            const p = await getPage();
            return text(p.watch.list.map(problemText).join('\n\n') || 'Nothing went wrong.');
          } catch (err) {
            return failed(err);
          }
        },
        { annotations: { readOnlyHint: true } },
      ),
    ],
  };
}
