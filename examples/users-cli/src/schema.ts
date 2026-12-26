import { z } from "zod";

export const id = z.string().regex(/^[1-9][0-9]*$/, "Expected a positive numeric user ID");
export const user = z.strictObject({
  name: z.string().trim().min(1).max(100),
  email: z.email(),
});
export const changes = user
  .partial()
  .refine(
    ({ name, email }) => name !== undefined || email !== undefined,
    "Provide at least one of name or email",
  );
export const limit = z.int().min(1).max(100);
export const query = z.string().trim().min(1).max(100);
