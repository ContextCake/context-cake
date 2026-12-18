import { channel } from 'node:diagnostics_channel'

// Packaging adapters can listen to a successful retrieval without the engine
// passing them any query, result, source, or other user data.
export const successfulRetrieval = channel('contextcake:successful-retrieval')
