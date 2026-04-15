import https from 'https';
import fs from 'fs';

const url = 'https://raw.githubusercontent.com/VATSTAR/ZLA/master/ZLA.sct2';
const file = fs.createWriteStream('./data/ZLA.sct2');

https.get(url, function(response) {
  if (response.statusCode === 200) {
      response.pipe(file);
      file.on('finish', function() {
        file.close();
        console.log('ZLA.sct2 downloaded successfully');
      });
  } else {
      console.log('Failed to download: ' + response.statusCode);
  }
}).on('error', function(err) {
  fs.unlink('./data/ZLA.sct2');
  console.log('Error: ', err.message);
});
