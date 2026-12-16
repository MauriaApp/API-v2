/**
 * A tool failure whose text is already the one the model should read.
 *
 * `safeErrorMessage` scrubs and truncates whatever it is given, which is the
 * right treatment for a scraper exception — but not for an answer we composed on
 * purpose. The path resolver, for example, replies with the candidates it saw,
 * and that list is the entire value of the error. Anything thrown as an
 * `McpToolError` therefore passes through untouched.
 */
export class McpToolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "McpToolError";
    }
}
