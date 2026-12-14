import { permanentRedirect } from "next/navigation";

// Spaces folded into Projects: grouped by space, every space and what it
// holds is there, and the sidebar tree holds each space itself.
export default function SpacesPage() {
  permanentRedirect("/dashboard/projects?group=space");
}
