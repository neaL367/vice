import { Workspace } from "../features/studio/workspace";
import { SwRegister } from "./sw-register";

export default function Page() {
  return (
    <div className="flex h-dvh flex-col bg-bg text-ink">
      <SwRegister />
      {/* The workspace is a synchronous client component: the old Suspense
          fallback never rendered, and its shell was unreachable code. */}
      <Workspace />
    </div>
  );
}
