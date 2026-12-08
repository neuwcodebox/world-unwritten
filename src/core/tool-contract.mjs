import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod/v4';

import { Fault, digest } from './files.mjs';

const nonBlank = z.string().min(1).regex(/\S/);
const recordId = nonBlank.describe(
  'The URL of the page to open, or its record ID from a tool result.',
);
const recordHeader = {
  id: recordId,
  title: z.string().describe('The record title.'),
  source: z.string().describe('Who or what the record comes from.'),
  site: z.string().optional().describe('The website or publication to search within.'),
  section: z
    .string()
    .optional()
    .describe('The page’s section within the site; nested levels are separated by /.'),
  navigation: z
    .strictObject({
      siteQuery: z.string().describe('Search query to list pages on this site.'),
      sectionQuery: z.string().optional().describe('Search query to list pages in this section.'),
      yearFilter: z.string().describe('Year range syntax to append to a search query.'),
    })
    .optional(),
  date: z.string().describe('The date as shown in the record.'),
  type: z
    .string()
    .optional()
    .describe('The kind of page, such as an article, forum post or report.'),
  url: z
    .string()
    .optional()
    .describe(
      'Address in this world. Pass it as id to open; cite with [page title](url). ' +
        'It is not an outside website.',
    ),
};
const preview = z.strictObject({
  ...recordHeader,
  snippet: z
    .string()
    .optional()
    .describe('A short excerpt. Open the record for its complete text.'),
});

export const toolDefinitions = {
  search: {
    title: 'Search records',
    description:
      'Search pages by keywords, or omit query to browse titles. ' +
      'Scope by site, nested section or publication year. Open a returned page to read it.',
    inputSchema: z.strictObject({
      context: nonBlank
        .optional()
        .describe(
          'Briefly explain what the user is trying to find out or what an earlier reference means ' +
            'when the query alone is not enough. ' +
            'Include only relevant details, not the full conversation.',
        ),
      query: nonBlank
        .optional()
        .describe('Words or a phrase to find. Omit to list titles in newest-first order.'),
      scope: z
        .strictObject({
          site: nonBlank.optional().describe('Site or publication name from a page.'),
          section: nonBlank
            .optional()
            .describe(
              'Section path from a page, such as Research/Climate. Includes nested sections.',
            ),
          fromYear: z
            .number()
            .int()
            .min(0)
            .max(9999)
            .optional()
            .describe('First publication year, inclusive.'),
          toYear: z
            .number()
            .int()
            .min(0)
            .max(9999)
            .optional()
            .describe('Last publication year, inclusive.'),
        })
        .optional()
        .describe('Combine any filters to narrow the search.'),
      cursor: z
        .string()
        .min(1)
        .max(2048)
        .optional()
        .describe('The nextCursor from your previous search. Reuse the same query and scope.'),
    }),
    outputSchema: z.strictObject({
      results: z
        .array(z.union([preview, z.strictObject({ title: z.string(), url: recordId })]))
        .describe(
          'Keyword matches in relevance order, ' +
            'or page titles and links in newest-first order when browsing.',
        ),
      availability: z
        .enum(['available', 'not_indexed', 'absent', 'unconfirmed'])
        .optional()
        .describe(
          'For scoped searches or browsing: available = visible pages found; ' +
            'not_indexed = no pages indexed yet; ' +
            'absent = the world established there are no such pages; ' +
            'unconfirmed = the search did not establish whether such pages exist. ' +
            'An empty result alone does not establish absence.',
        ),
      nextCursor: z
        .string()
        .optional()
        .describe('Pass this as cursor to see more matches. Absent on the last page.'),
    }),
    annotations: { openWorldHint: false },
  },
  open: {
    title: 'Read a record',
    description:
      'Read a page in full using its URL or ID from search, an action result, ' +
      'or a citation in a page. Follow citations with open; they lead to other pages in this world.',
    inputSchema: z.strictObject({ id: recordId }),
    outputSchema: z.strictObject({
      ...recordHeader,
      body: z.string().describe('The complete text of the record as available to you.'),
    }),
    annotations: { openWorldHint: false },
  },
  interact: {
    title: 'Take an action',
    description:
      'Carry out one concrete action the user wants to take, such as ' +
      '“I ask the harbor clerk whether the ferry returned.” State who or what the action concerns. ' +
      'Use search or open instead if the user only wants to inspect existing records. ' +
      'Do not take an action the user has not requested.',
    inputSchema: z.strictObject({
      action: nonBlank.describe(
        'One intended action in natural language, written from the acting person’s point of view.',
      ),
      context: nonBlank
        .optional()
        .describe(
          'Briefly supply the purpose or earlier facts needed to interpret this action, ' +
            'such as which person or document the user meant. ' +
            'Do not add other actions or include the full conversation.',
        ),
    }),
    outputSchema: z.strictObject({
      status: z
        .enum(['done', 'clarify', 'blocked', 'declined'])
        .describe(
          'done: handled; clarify: ask the user for the missing detail; ' +
            'blocked: could not be carried out; declined: the user declined the action.',
        ),
      text: z.string().describe('The observed outcome or a question needed before proceeding.'),
      records: z.array(preview).describe('Related records you can open, when available.'),
    }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
};

export const dynamicTools = Object.entries(toolDefinitions).map(
  ([name, { description, inputSchema }]) => {
    const { $schema, ...schema } = z.toJSONSchema(inputSchema, { target: 'draft-7' });
    return { type: 'function', name, description, inputSchema: schema, deferLoading: false };
  },
);

function header(record) {
  const { id, title, source, date } = record;
  const result = { id, title, source, date };
  for (const field of ['type', 'url', 'site', 'section', 'navigation']) {
    if (record[field] !== undefined) {
      result[field] = record[field];
    }
  }
  return result;
}

function recordPreview(record) {
  return {
    ...header(record),
    ...(record.snippet === undefined ? {} : { snippet: record.snippet }),
  };
}

function searchQuery(input) {
  const { site, section, fromYear, toYear } = input.scope ?? {};
  const parts = [input.query ?? '*'];
  if (site) {
    parts.push('site:' + JSON.stringify(site.trim()));
  }
  if (section) {
    parts.push('section:' + JSON.stringify(section.trim()));
  }
  if (fromYear !== undefined || toYear !== undefined) {
    const year = (value) => (value === undefined ? '' : String(value).padStart(4, '0'));
    parts.push('year:' + year(fromYear) + '..' + year(toYear));
  }
  return parts.join(' ');
}

// A cursor belongs to the caller and query that produced it. Keeping pagination
// state opaque lets the caller continue a search without learning storage details.
export function createToolContract() {
  const key = randomBytes(32);

  function encode(value, scope) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(scope));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  function decode(value, scope, query) {
    try {
      const data = Buffer.from(value, 'base64url');
      if (data.length <= 28 || data.toString('base64url') !== value) {
        throw Error();
      }
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(scope));
      decipher.setAuthTag(data.subarray(12, 28));
      const decrypted = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
      const page = JSON.parse(decrypted.toString('utf8'));
      if (page.query !== digest(query)) {
        throw Error();
      }
      return { offset: page.offset, revision: page.revision, mode: page.mode };
    } catch {
      throw new Fault(
        'STALE_SEARCH',
        'This search page is unavailable. Search again without a cursor.',
        409,
      );
    }
  }

  async function search(input, call, scope) {
    const query = searchQuery(input);
    const continuation = input.cursor
      ? decode(input.cursor, scope, query)
      : input.context
        ? { context: input.context.trim() }
        : {};
    const data = await call('search', { query, ...continuation });
    const result = {
      results:
        data.mode === 'browse'
          ? data.results.map(({ title, url }) => ({ title, url }))
          : data.results.map(recordPreview),
      ...(data.availability ? { availability: data.availability } : {}),
    };
    if (data.nextOffset !== undefined) {
      result.nextCursor = encode(
        {
          query: digest(query),
          offset: data.nextOffset,
          revision: data.revision,
          mode: data.mode,
        },
        scope,
      );
    }
    return result;
  }

  return {
    async invoke(name, args, call, scope = '') {
      const definition = toolDefinitions[name];
      if (!Object.hasOwn(toolDefinitions, name)) {
        throw new Fault('NO_TOOL', 'This operation is not available.');
      }
      const validated = definition.inputSchema.safeParse(args);
      if (!validated.success) {
        throw new Fault('BAD_REQUEST', 'Check the input fields for this operation.');
      }
      const input = validated.data;
      let result;
      if (name === 'search') {
        result = await search(input, call, scope);
      } else if (name === 'open') {
        const data = await call(name, input);
        result = { ...header(data), body: data.body };
      } else {
        const data = await call(name, input);
        result = {
          status: data.status,
          text: data.text ?? data.message,
          records: (data.documents ?? []).map(recordPreview),
        };
      }
      return definition.outputSchema.parse(result);
    },
  };
}

const safeFailures = new Map([
  ['BAD_REQUEST', ['INVALID_INPUT', 'Check the input fields for this operation.']],
  ['BAD_QUERY', ['INVALID_INPUT', 'Enter a search query.']],
  ['BAD_ACTION', ['INVALID_INPUT', 'Describe one action the user wants to take.']],
  [
    'STALE_SEARCH',
    ['SEARCH_PAGE_UNAVAILABLE', 'This search page is unavailable. Search again without a cursor.'],
  ],
  ['NOT_FOUND', ['RECORD_UNAVAILABLE', 'That record is not available to you.']],
  ['FORBIDDEN', ['ACCESS_DENIED', 'You do not have access.']],
  [
    'ACCESS_CHANGED',
    ['ACCESS_CHANGED', 'Your access changed. Check what you can see before continuing.'],
  ],
  ['CANCELLED', ['CANCELLED', 'The operation was cancelled.']],
  [
    'EMBEDDINGS_UNAVAILABLE',
    ['SEARCH_UNAVAILABLE', 'Search is unavailable. No search results were returned.'],
  ],
  ['RUNNER_UNAVAILABLE', ['OPERATION_UNAVAILABLE', 'The operation is currently unavailable.']],
  ['RUNNER_EXIT', ['SERVICE_STOPPED', 'The service stopped before returning an outcome.']],
  ['RUNNER_STOPPED', ['SERVICE_STOPPED', 'The service stopped before returning an outcome.']],
  ['SESSION_UNAVAILABLE', ['SESSION_UNAVAILABLE', 'The conversation is unavailable.']],
]);

export function toolError(error) {
  const [code, message] = safeFailures.get(error?.code) ?? [
    'OPERATION_FAILED',
    'The operation could not be completed.',
  ];
  return { error: code, message };
}
