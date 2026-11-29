import { AdminOrderScreen } from "@/screens/admin";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AdminOrderScreen id={id} />;
}
