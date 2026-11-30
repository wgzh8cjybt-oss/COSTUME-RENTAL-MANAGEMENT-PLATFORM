import { AdminCustomerScreen } from "@/screens/admin-customers";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AdminCustomerScreen id={id} />;
}
