import https from 'https';

const options = {
  hostname: 'api.github.com',
  path: '/search/repositories?q=ZKC+sector',
  headers: { 'User-Agent': 'Node.js' }
};

https.get(options, res => {
  let d = '';
  res.on('data', c => d += c);
  res.on('end', () => console.log(JSON.parse(d).items?.map(i => i.full_name).join(', ')));
});
