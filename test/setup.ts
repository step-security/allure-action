import { vi } from "vitest";

export const gh = {
  rest: {
    issues: {
      createComment: vi.fn(),
      deleteComment: vi.fn(),
      listComments: vi.fn(),
      updateComment: vi.fn(),
    },
    checks: {
      create: vi.fn(),
    },
  },
};
