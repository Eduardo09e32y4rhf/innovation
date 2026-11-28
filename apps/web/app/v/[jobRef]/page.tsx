import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { JobDetails } from '../../carreiras/[companyId]/[jobId]/job-details';
import { decodeJobRef, shortJobPath } from '../../carreiras/_lib/job-ref';
import { publicJobMetadata } from '../../carreiras/_lib/job-metadata';

type ShortJobPageProps = { params: Promise<{ jobRef: string }> };

export async function generateMetadata(props: ShortJobPageProps): Promise<Metadata> {
  const { jobRef } = await props.params;
  const jobId = decodeJobRef(jobRef);
  if (!jobId) return { title: 'Vaga | Innovation RH Connect' };
  return publicJobMetadata(jobId, shortJobPath(jobId));
}

export default async function ShortJobPage(props: ShortJobPageProps) {
  const { jobRef } = await props.params;
  const jobId = decodeJobRef(jobRef);
  if (!jobId) notFound();
  return <JobDetails jobId={jobId} />;
}
