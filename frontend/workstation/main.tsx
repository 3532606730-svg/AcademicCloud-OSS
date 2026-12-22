import { bootstrapWorkstation } from "../src/workstation-bootstrap.ts";

void bootstrapWorkstation(() => import("../src/workstation-main.tsx"));
