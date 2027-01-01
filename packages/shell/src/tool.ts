import type { Tool, ToolContext } from "@crosswise/core";
import { z } from "zod";

/** A tool whose input is checked against `schema` before `check` and `run` see it. */
export function defineTool<S extends z.ZodObject>(
  spec: {
    name: string;
    /** A function is read each time, for a description that changes, like a list of folders. */
    description: string | (() => string);
    readOnly: boolean;
    schema: S;
    /** Throws when a well-formed input still can't run. */
    check?: (input: z.infer<S>) => Promise<unknown>;
  },
  run: (input: z.infer<S>, context: ToolContext) => Promise<string>,
): Tool {
  const schema = spec.schema.strict();
  const { $schema: _drop, ...inputSchema } = z.toJSONSchema(schema, { io: "input" });
  const parse = (input: unknown): z.infer<S> => {
    const parsed = schema.safeParse(input ?? {});
    if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
    return parsed.data as z.infer<S>;
  };
  const { description } = spec;
  return {
    name: spec.name,
    get description() {
      return typeof description === "function" ? description() : description;
    },
    inputSchema,
    readOnly: spec.readOnly,
    async check(input) {
      try {
        await spec.check?.(parse(input));
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    run: (input, context) => run(parse(input), context),
  };
}
