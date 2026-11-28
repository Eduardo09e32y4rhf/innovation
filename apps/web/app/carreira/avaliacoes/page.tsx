import { AssessmentsClient } from './assessments-client';

export default async function AssessmentsPage({ searchParams }: { searchParams: Promise<{ jobId?: string | string[] }> }) {
  const { jobId } = await searchParams;
  const id = typeof jobId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(jobId) ? jobId : '';
  return <AssessmentsClient key={id} jobId={id} />;
}
