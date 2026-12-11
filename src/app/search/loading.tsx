export default function Loading() {
  return (
    <div className='min-h-screen pt-20 px-4 sm:px-8 max-w-[2560px] mx-auto bg-white dark:bg-black'>
      <div className='h-12 max-w-2xl mx-auto rounded-xl bg-gray-200 dark:bg-gray-800 animate-pulse mb-8' />
      <div className='grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-4'>
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} className='space-y-2'>
            <div className='aspect-[2/3] rounded-xl bg-gray-200 dark:bg-gray-800 animate-pulse' />
            <div className='h-4 w-3/4 rounded bg-gray-200 dark:bg-gray-800 animate-pulse' />
          </div>
        ))}
      </div>
    </div>
  );
}
