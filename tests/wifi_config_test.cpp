#include <cassert>
#include <vector>
#include "../hardware/sketch_oct12a/wifi_config.h"

int main() {
  MissingAccessPoint missing;
  assert(!missing.recent("NJU-WLAN", 10));
  missing.miss("NJU-WLAN", UINT32_MAX - 500);
  assert(missing.recent("NJU-WLAN", 200));
  assert(!missing.recent("hotspot", 200));
  assert(!missing.recent("NJU-WLAN", 60000));
  missing.clear();
  assert(!missing.recent("NJU-WLAN", 300));
  std::vector<uint8_t> data = {1,1,8,0,201,69,1,0};
  data.insert(data.end(),32,7);
  data.insert(data.end(),{10,53,42,22,'N','J','U','-','W','L','A','N'});
  WifiPhotoConfig config;
  assert(parseWifiConfig(data.data(),data.size(),config));
  assert(config.enabled && config.port==17865 && config.hostCount==1);
  assert(strcmp(config.ssid,"NJU-WLAN")==0 && config.password[0]==0);
  assert(strlen(config.key)==64 && config.key[0]=='0' && config.key[1]=='7');
  for (size_t i=0; i<data.size(); ++i) assert(!parseWifiConfig(data.data(),i,config));
  auto bad=data; bad[6]=5; assert(!parseWifiConfig(bad.data(),bad.size(),config));
  bad=data; bad[40]=127; assert(!parseWifiConfig(bad.data(),bad.size(),config));
  bad=data; bad[44]=0; assert(!parseWifiConfig(bad.data(),bad.size(),config));
  bad=data; bad[7]=1; assert(!parseWifiConfig(bad.data(),bad.size(),config));
  assert(config.enabled && strcmp(config.ssid,"NJU-WLAN")==0); // Failed input never mutates active config.
  WifiConfigAssembler assembler;
  const uint8_t begin[]={1,52,0}, commit[]={3};
  assert(!assembler.receive(begin,3,100,config));
  uint8_t sequence=0;
  for(size_t i=0;i<data.size();i+=18) {
    auto count=data.size()-i; if(count>18)count=18;
    std::vector<uint8_t> chunk={2,sequence++}; chunk.insert(chunk.end(),data.begin()+i,data.begin()+i+count);
    assert(!assembler.receive(chunk.data(),chunk.size(),101,config));
  }
  assert(assembler.receive(commit,1,102,config));
  assert(!assembler.receive(commit,1,103,config)); // No replay of completed config.
  assembler.receive(begin,3,200,config);
  const uint8_t wrong[]={2,1,1,0};
  assert(!assembler.receive(wrong,4,201,config));
  assert(!assembler.receive(commit,1,202,config));
  assembler.receive(begin,3,300,config);
  assert(!assembler.receive(commit,1,10401,config));
  assembler.receive(begin,3,400,config); assembler.reset();
  assert(!assembler.receive(commit,1,401,config));
  const uint8_t disable[]={1,0};
  assert(parseWifiConfig(disable,2,config));
  assert(!config.enabled && config.key[0]==0 && config.ssid[0]==0);
  // Exactly 64 hexadecimal digits are a raw PSK, with a separate terminator.
  auto raw=data; raw[3]=64; raw.insert(raw.end(),64,'A');
  assert(parseWifiConfig(raw.data(),raw.size(),config));
  assert(strlen(config.password)==64 && config.password[64]==0);
  assert(config.password[0]=='A' && config.password[63]=='A');
  auto invalid=raw; invalid.back()='x'; assert(!parseWifiConfig(invalid.data(),invalid.size(),config));
  invalid=raw; invalid[3]=65; invalid.push_back('a'); assert(!parseWifiConfig(invalid.data(),invalid.size(),config));
  assert(strlen(config.password)==64); // Invalid input retains the old valid key.
  const uint8_t rawBegin[]={1,116,0};
  assert(!assembler.receive(rawBegin,3,20000,config)); sequence=0;
  for(size_t i=0;i<raw.size();i+=18) {
    auto count=raw.size()-i; if(count>18)count=18;
    std::vector<uint8_t> chunk={2,sequence++}; chunk.insert(chunk.end(),raw.begin()+i,raw.begin()+i+count);
    assert(!assembler.receive(chunk.data(),chunk.size(),20001,config));
  }
  assert(assembler.receive(commit,1,20002,config));
  assert(strlen(config.password)==64 && config.password[64]==0);
}
