import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { publicJobMetadata } from '../../_lib/job-metadata';
import { shortJobPath } from '../../_lib/job-ref';

type JobDetailsPageProps = {
  params: Promise<{ companyId: string; jobId: string }>;
};

export async function generateMetadata(props: JobDetailsPageProps): Promise<Metadata> {
  const { jobId } = await props.params;
  try {
    return await publicJobMetadata(jobId, shortJobPath(jobId));
  } catch {
    return { title: 'Detalhes da vaga | Innovation RH Connect' };
  }
}

export default async function JobDetailsPage(props: JobDetailsPageProps) {
  const params = await props.params;
  let target: string;
  try {
    target = shortJobPath(params.jobId);
  } catch {
    notFound();
  }
  redirect(target);
}
