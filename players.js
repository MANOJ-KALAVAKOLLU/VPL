// name, role (BAT, WK, FAST, SPIN, AR), foreign (0/1), base price. Friend roles are placeholders: edit them.
const list = `muniroa,WK,0,300;Dhananna,BAT,0,200;Mahesh,AR,0,400;Manoj,BAT,0,200;sai,FAST,0,200;Chandu,BAT,0,200;Sudhakar,SPIN,0,200;Madhu,FAST,0,200;sivakoti,AR,0,300;Karthik,BAT,0,200;muniraja,AR,0,400;Ramesh,SPIN,0,200;Mohan,AR,0,300;Vinay,FAST,0,100
Virat Kohli,BAT,0,1000;Rohit Sharma,BAT,0,1000;Jasprit Bumrah,FAST,0,1000;MS Dhoni,WK,0,800;Hardik Pandya,AR,0,800;Ravindra Jadeja,AR,0,700;Shubman Gill,BAT,0,700;Suryakumar Yadav,BAT,0,800;Rishabh Pant,WK,0,700;KL Rahul,WK,0,600;Mohammed Siraj,FAST,0,500;Kuldeep Yadav,SPIN,0,500;Yuzvendra Chahal,SPIN,0,400;Arshdeep Singh,FAST,0,400
Travis Head,BAT,1,800;Jos Buttler,WK,1,800;Heinrich Klaasen,WK,1,700;Rashid Khan,SPIN,1,900;Sunil Narine,SPIN,1,700;Pat Cummins,FAST,1,800;Mitchell Starc,FAST,1,800;Trent Boult,FAST,1,600;Glenn Maxwell,AR,1,500;Andre Russell,AR,1,600;Nicholas Pooran,WK,1,700;David Miller,BAT,1,400`;
module.exports = list.split(/[;\n]/).map((r, i) => {
  const [name, role, foreign, base] = r.split(',');
  return { id: i, name, role, foreign: +foreign, base: +base };
});
