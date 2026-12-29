mergeInto(LibraryManager.library, {
  DaiSpace_Install: function () {
    if (typeof window === 'undefined' || window.__daiSpacePlan) return;
    window.__daiSpacePlan = true;
    window.addEventListener('message', function (ev) {
      var data = ev.data;
      if (!data || data.type !== 'dai-space-plan' || !data.plan) return;
      var payload = typeof data.plan === 'string' ? data.plan : JSON.stringify(data.plan);
      SendMessage('SpaceRoom', 'ApplyPlan', payload);
    });
  }
});
