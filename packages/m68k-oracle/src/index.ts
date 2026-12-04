/**
 * @seer-project/m68k-oracle: run an Amiga (or any flat 68k) program's own routines under musashi
 * and diff them against a port. The C core ships as source (`csrc/`) and is built by the
 * `build-m68k-oracle` bin; this module is the client, the program-image reader and the vector store.
 */
export * from './client.js';
export * from './image.js';
export * from './vectors.js';
