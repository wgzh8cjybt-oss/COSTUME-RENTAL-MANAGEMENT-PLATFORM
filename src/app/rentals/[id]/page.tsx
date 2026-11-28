import { RentalScreen } from "@/screens/rentals";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <RentalScreen id={id} />;
}
