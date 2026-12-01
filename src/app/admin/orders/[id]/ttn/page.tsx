import { AdminTtnScreen } from "@/screens/admin";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AdminTtnScreen id={id} />;
}
