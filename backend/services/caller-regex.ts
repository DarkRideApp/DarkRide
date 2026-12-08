/**
 * Caller-supplied regexes run on RE2 with length and program-size caps.
 * The implementation lives in shared/ so the frontend's URL filter and the
 * backend use the same checks; see shared/lib/safe-regex.ts.
 */
export * from '../../shared/lib/safe-regex';
